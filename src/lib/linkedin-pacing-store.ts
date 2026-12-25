import "server-only";

import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { agentTasks, linkedinConnection, linkedinReadSessions, notificationPreferences, requests } from "@/db/schema";
import {
  linkedinPacingSettings,
  linkedinReadDecision,
  localDay,
  nextLinkedinReadTime,
  paceFromTask,
  restAfterRefusal,
  restAfterSignIn,
  sittingRecord,
  type LinkedinPace,
  type LinkedinPacingSettings,
  type PacingInput,
  type ReadDecision,
  type ReadPurpose,
  type SittingSummary,
} from "@/lib/linkedin-pacing";
import { DEFAULT_TIME_ZONE, isValidTimeZone } from "@/lib/time";
import { WORKSPACE_ID } from "@/lib/workspace-values";

// Reads and writes of the LinkedIn reading record: one row per sitting, the
// rest after trouble and the next planned start. The rules themselves are in
// linkedin-pacing.ts. This module must not import agent-tasks or
// linkedin-connection-store: both call into it.

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type Connection = typeof linkedinConnection.$inferSelect;
type Session = typeof linkedinReadSessions.$inferSelect;
type TaskRef = { id: string; attemptCount: number };

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * One reading at a time, whoever asks: a worker's claim and the planner take
 * this lock before they look at the record, and hold it to the end of their
 * transaction. It is taken after any task row lock and before the connection row.
 */
export async function lockLinkedinReading(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('owner:linkedin-reading'))`);
}

/** The owner's timezone: her calendar day and waking hours are counted in it. */
export async function ownerTimeZone(tx: Tx) {
  const [preference] = await tx.select({ timeZone: notificationPreferences.timeZone }).from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1);
  return preference?.timeZone && isValidTimeZone(preference.timeZone) ? preference.timeZone : DEFAULT_TIME_ZONE;
}

function summary(row: Session): SittingSummary {
  return {
    startedAt: row.startedAt, endedAt: row.endedAt,
    allowedResultPages: row.allowedResultPages, allowedJobPages: row.allowedJobPages, allowedSeconds: row.allowedSeconds,
    resultPages: row.resultPages, jobPages: row.jobPages, seconds: row.seconds,
    stopReason: row.stopReason, trouble: row.trouble, leftJobPages: row.leftJobPages, leftSearches: row.leftSearches,
  };
}

/**
 * A sitting whose task no longer runs that attempt has ended, whatever became
 * of the worker. It is closed without numbers, so it counts as its whole
 * allowance. Every ordinary ending closes its own sitting; this catches the rest.
 */
async function closeAbandonedSessions(tx: Tx, now: Date) {
  await tx.update(linkedinReadSessions).set({
    endedAt: sql`least(${now.toISOString()}::timestamptz, ${linkedinReadSessions.startedAt} + make_interval(secs => ${linkedinReadSessions.allowedSeconds}))`,
    stopReason: sql`coalesce(${linkedinReadSessions.stopReason}, 'not_reported')`,
  }).where(and(
    isNull(linkedinReadSessions.endedAt),
    sql`not exists (select 1 from ${agentTasks} where ${agentTasks.id} = ${linkedinReadSessions.taskId} and ${agentTasks.status} = 'running' and ${agentTasks.attemptCount} = ${linkedinReadSessions.attempt})`,
  ));
}

/** Everything the rules need to decide about a reading at `now`. Queries run one at a time, as the driver needs inside a transaction. */
export async function readPacingInput(tx: Tx, connection: Pick<Connection, "connectedAt" | "restUntil" | "restCause" | "signinTaskId" | "signinOutcome"> | null, now: Date): Promise<PacingInput> {
  const timeZone = await ownerTimeZone(tx);
  await closeAbandonedSessions(tx, now);
  const day = localDay(now, timeZone);
  const today = await tx.select().from(linkedinReadSessions).where(eq(linkedinReadSessions.localDate, day)).orderBy(asc(linkedinReadSessions.startedAt));
  const [earlier] = await tx.select().from(linkedinReadSessions).where(lt(linkedinReadSessions.localDate, day)).orderBy(desc(linkedinReadSessions.startedAt)).limit(1);
  const [running] = await tx.select({ id: linkedinReadSessions.id }).from(linkedinReadSessions).where(isNull(linkedinReadSessions.endedAt)).limit(1);
  // A sign-in uses the same browser profile as a reading, so the two never overlap.
  let signingIn = false;
  if (connection?.signinTaskId && connection.signinOutcome === null) {
    const [signin] = await tx.select({ status: agentTasks.status }).from(agentTasks).where(eq(agentTasks.id, connection.signinTaskId)).limit(1);
    signingIn = signin?.status === "queued" || signin?.status === "running";
  }
  return {
    now, timeZone,
    connectedAt: connection?.connectedAt ?? null,
    restUntil: connection?.restUntil ?? null,
    restCause: connection?.restCause ?? null,
    today: today.map(summary),
    lastBeforeToday: earlier ? summary(earlier) : null,
    open: Boolean(running) || signingIn,
  };
}

/** Whether LinkedIn may be read now for this purpose, and how much. Take `lockLinkedinReading` first. */
export async function decideLinkedinRead(tx: Tx, connection: Connection, purpose: ReadPurpose, now: Date, settings: LinkedinPacingSettings = linkedinPacingSettings()): Promise<{ decision: ReadDecision; input: PacingInput }> {
  const input = await readPacingInput(tx, connection, now);
  return { decision: linkedinReadDecision(settings, input, purpose), input };
}

/** Records the sitting a claim was given. One row per task attempt. */
export async function openLinkedinSession(tx: Tx, task: TaskRef, purpose: ReadPurpose, pace: LinkedinPace, now: Date) {
  const timeZone = await ownerTimeZone(tx);
  await tx.insert(linkedinReadSessions).values({
    taskId: task.id, attempt: task.attemptCount, purpose, localDate: localDay(now, timeZone), startedAt: now,
    allowedResultPages: pace.maxResultPages, allowedJobPages: pace.maxJobPages, allowedSeconds: pace.maxSeconds,
  }).onConflictDoNothing({ target: [linkedinReadSessions.taskId, linkedinReadSessions.attempt] });
}

/** Whether this attempt of the task was given a sitting (open or closed). */
export async function linkedinSessionFor(tx: Tx, task: TaskRef) {
  const [session] = await tx.select({ id: linkedinReadSessions.id, endedAt: linkedinReadSessions.endedAt }).from(linkedinReadSessions)
    .where(and(eq(linkedinReadSessions.taskId, task.id), eq(linkedinReadSessions.attempt, task.attemptCount))).limit(1);
  return session ?? null;
}

/**
 * Closes the sitting of a task attempt with the worker's own numbers, when it
 * sent any. Without them the sitting keeps no numbers and counts as its whole
 * allowance, and `fallbackStop` says how the task ended. A refusal starts a
 * rest. The next planned start is drawn again from the new record.
 */
export async function closeLinkedinSession(
  tx: Tx,
  task: TaskRef,
  outcome: { result?: unknown; checkpoint?: unknown; fallbackStop: "not_reported" | "lease_expired" | "cancelled" | "browser_unavailable" | "app_api_error" },
  now: Date,
  settings: LinkedinPacingSettings = linkedinPacingSettings(),
) {
  const [session] = await tx.select().from(linkedinReadSessions)
    .where(and(eq(linkedinReadSessions.taskId, task.id), eq(linkedinReadSessions.attempt, task.attemptCount), isNull(linkedinReadSessions.endedAt)))
    .for("update").limit(1);
  if (!session) return null;
  const record = sittingRecord(paceFromTask(outcome.result, outcome.checkpoint));
  const stopReason = record?.stopReason ?? outcome.fallbackStop;
  // The worker's own word for the trouble is the more exact one; the app's mark at a sign-out stands without it.
  const trouble = record?.trouble ?? session.trouble;
  await tx.update(linkedinReadSessions).set({
    endedAt: now,
    resultPages: record?.resultPages ?? null, jobPages: record?.jobPages ?? null, seconds: record?.seconds ?? null,
    stopReason, trouble,
    leftJobPages: record?.leftJobPages ?? null, leftSearches: record?.leftSearches ?? null,
    connectionCountry: record?.connectionCountry ?? null,
    record: record?.record ?? null,
  }).where(eq(linkedinReadSessions.id, session.id));
  const rest = stopReason === "source_backoff" && trouble === "refused" ? restAfterRefusal(settings, now) : null;
  await tx.update(linkedinConnection).set({
    // A longer rest already running is never shortened.
    ...(rest ? {
      restUntil: sql`greatest(coalesce(${linkedinConnection.restUntil}, ${rest.until.toISOString()}::timestamptz), ${rest.until.toISOString()}::timestamptz)`,
      restCause: sql`case when ${linkedinConnection.restUntil} is not null and ${linkedinConnection.restUntil} > ${rest.until.toISOString()}::timestamptz then ${linkedinConnection.restCause} else ${rest.cause} end`,
    } : {}),
    nextReadAt: null,
    updatedAt: now,
  }).where(eq(linkedinConnection.id, WORKSPACE_ID));
  return { stopReason, trouble };
}

/**
 * LinkedIn signed the owner out, asked for a check or showed another account
 * during this task's sitting. The worker's record says which when it arrives;
 * until then the sitting is marked as the worst of them, so a worker that never
 * reports still leads to the longer rest.
 */
export async function markSessionSignedOut(tx: Tx, taskId: string) {
  await tx.update(linkedinReadSessions).set({ trouble: sql`coalesce(${linkedinReadSessions.trouble}, 'challenge')` })
    .where(and(eq(linkedinReadSessions.taskId, taskId), isNull(linkedinReadSessions.endedAt)));
}

/**
 * Signing in again is the answer a planned reading was waiting for when it
 * stopped at a sign-out or a check. It is closed, never run again: the next
 * reading is planned afresh, after the rest. A search the owner started herself
 * keeps waiting for her Retry, as before.
 */
export async function closePlannedReadingsAnsweredBySignIn(tx: Tx, now: Date) {
  const closed = await tx.update(agentTasks).set({ status: "cancelled", completedAt: now, updatedAt: now }).where(and(
    eq(agentTasks.kind, "search"),
    eq(agentTasks.status, "waiting_for_user"),
    sql`${agentTasks.payload}->'linkedinSitting' = 'true'::jsonb`,
    sql`exists (select 1 from ${linkedinReadSessions} where ${linkedinReadSessions.taskId} = ${agentTasks.id}
      and (${linkedinReadSessions.stopReason} = 'authentication_required' or ${linkedinReadSessions.trouble} in ('challenge', 'different_account', 'signed_out')))`,
  )).returning({ requestId: agentTasks.requestId });
  const requestIds = closed.map((task) => task.requestId).filter((id): id is string => id !== null);
  if (requestIds.length) await tx.update(requests).set({ status: "dismissed", updatedAt: now }).where(and(inArray(requests.id, requestIds), eq(requests.status, "open")));
  return closed.length;
}

/**
 * The rest that starts when the owner signs in again, from what ended the
 * connection before: the newest troubled sitting since the earlier sign-in,
 * and how many checks the last 30 days saw.
 */
export async function restAfterLinkedinSignIn(tx: Tx, previousConnectedAt: Date | null, now: Date, settings: LinkedinPacingSettings = linkedinPacingSettings()) {
  const since = previousConnectedAt ?? new Date(0);
  const [last] = await tx.select({ trouble: linkedinReadSessions.trouble }).from(linkedinReadSessions)
    .where(and(gte(linkedinReadSessions.startedAt, since), inArray(linkedinReadSessions.trouble, ["challenge", "different_account", "signed_out"])))
    .orderBy(desc(linkedinReadSessions.startedAt)).limit(1);
  const [checks] = await tx.select({ count: sql<number>`count(*)::int` }).from(linkedinReadSessions)
    .where(and(gte(linkedinReadSessions.startedAt, new Date(now.getTime() - 30 * DAY_MS)), inArray(linkedinReadSessions.trouble, ["challenge", "different_account"])));
  return restAfterSignIn(settings, last?.trouble ?? null, checks?.count ?? 0, now);
}

/**
 * The next planned start: the stored one, or a new one drawn at random inside
 * the owner's waking hours and stored. `dayAllowed` passes over the days the
 * owner's search schedule does not run.
 */
export async function plannedLinkedinReadTime(
  tx: Tx,
  connection: Connection,
  input: PacingInput,
  options: { random?: () => number; dayAllowed?: (day: string) => boolean; redraw?: boolean; settings?: LinkedinPacingSettings } = {},
) {
  if (connection.nextReadAt && !options.redraw) return connection.nextReadAt;
  const slot = nextLinkedinReadTime(options.settings ?? linkedinPacingSettings(), input, options.random, options.dayAllowed);
  await tx.update(linkedinConnection).set({ nextReadAt: slot, updatedAt: input.now }).where(eq(linkedinConnection.id, WORKSPACE_ID));
  return slot;
}

export async function clearPlannedLinkedinRead(tx: Tx, now: Date) {
  await tx.update(linkedinConnection).set({ nextReadAt: null, updatedAt: now }).where(and(eq(linkedinConnection.id, WORKSPACE_ID), sql`${linkedinConnection.nextReadAt} is not null`));
}
