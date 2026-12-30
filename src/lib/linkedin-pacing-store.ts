import "server-only";

import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { agentTasks, linkedinConnection, linkedinReadSessions, notificationPreferences, requests } from "@/db/schema";
import {
  LINKEDIN_UNREPORTED_READING_USD,
  firstDayOfNextMonth,
  linkedinPacingSettings,
  linkedinReadDecision,
  localDay,
  nextLinkedinReadTime,
  pacesFromTask,
  readingEnding,
  readingInDoubt,
  restAfterRefusal,
  restAfterSignIn,
  troubleKeptBeside,
  troubleRank,
  type LinkedinPace,
  type LinkedinPacingSettings,
  type PacingInput,
  type ReadDecision,
  type LinkedinTrouble,
  type ReadPurpose,
  type SittingRecord,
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
 * A reading whose worker did not confirm that its browser stopped may have
 * left it running: the reading ended without a report, or the report says the
 * stop was not confirmed. The worker gives the hosted browser the reading's
 * time plus a few minutes; until that has passed, the profile counts as in use.
 */
const UNCONFIRMED_BROWSER_GRACE_SECONDS = 6 * 60;

/**
 * One reading at a time, whoever asks. Whatever decides, starts or ends a
 * reading holds this lock to the end of its transaction: a worker's claim, the
 * planner, the end of a reading (its report, failure, wait, cancellation or
 * expired lease), a worker's word of trouble and a finished sign-in. The order
 * is always the same, so none of them can wait on another in a circle: a task
 * row first (when the transaction locks one), then the search settings row,
 * then scan runs (a finished or failed search, a reading's scan state and a
 * worker's word of trouble lock those), then this lock, then the reading rows and the
 * connection row. No transaction asks for this lock after it has written a
 * reading row or the connection row, and none locks the settings row or a scan
 * run while it holds this lock.
 */
export async function lockLinkedinReading(tx: Tx) {
  // Readings and sign-ins share one browser profile, so both take this lock
  // first and read the connection only once they hold it.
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
    inDoubt: readingInDoubt(row.record),
  };
}

type ReadingEvidence = {
  stop?: ReturnType<typeof readingEnding>;
  reports?: SittingRecord[];
  close?: { fallbackStop: string; endedAt: Date; stageFinished?: boolean };
};

/**
 * Every stop, report and task ending passes here under the reading lock, even
 * after progress closed the sitting. Charge the first settlement once. Keep
 * the worst ending, a refusal beside it, and every reason to end the day.
 */
async function mergeSession(tx: Tx, row: Session, evidence: ReadingEvidence, now: Date, settings: LinkedinPacingSettings) {
  const { reports = [], close, stop } = evidence;
  const first = reports[0];
  const settling = !row.endedAt && close;
  const previous = readingEnding(row.stopReason, row.trouble);
  const words = [row.earlierTrouble, previous.trouble, stop?.trouble, ...reports.flatMap((r) => [r.earlierTrouble, r.trouble])];
  const worst = words.reduce((a, b) => troubleRank(b) > troubleRank(a) ? b : a, previous.trouble);
  const worse = troubleRank(worst) > troubleRank(previous.trouble);
  const { stopReason, trouble } = worst ? readingEnding(null, worst)
    : settling ? readingEnding(first?.stopReason ?? settling.fallbackStop, null) : previous;
  const earlierTrouble = troubleKeptBeside(trouble, words);
  const base = row.record ?? first?.record;
  const record = base ? { ...base, stopReason, trouble, earlierTrouble } as Record<string, unknown> : null;
  let browserClosed = settling ? (first?.browserOpened === false ? true : first?.browserClosed ?? null) : row.browserClosed;
  for (const report of reports) {
    if (!record) break;
    if (report.browserOpened !== false && report.browserClosed === false) {
      record.browserClosed = browserClosed = false;
    }
    const connection = report.record.connection as Record<string, unknown> | null;
    if (connection?.held === false) record.connection = { ...((record.connection as object | null) ?? connection), held: false };
    if (report.browserOpened !== false && readingInDoubt(report.record)) {
      record.browserOpened = true;
      // A missing answer or a lost reader cannot be cleared by another copy.
      if (!["clear", "trouble", "not_needed"].includes(String(report.record.finalCheck))) record.finalCheck = report.record.finalCheck;
      else if (connection?.mode === "local" && report.browserClosed === false) record.finalCheck = "unanswered";
    }
  }
  if (record && trouble && record.finalCheck === "clear") record.finalCheck = "trouble";
  await tx.update(linkedinReadSessions).set({
    ...(settling ? {
      endedAt: settling.endedAt,
      resultPages: first?.resultPages ?? null, jobPages: first?.jobPages ?? null, seconds: first?.seconds ?? null,
      leftJobPages: first?.leftJobPages ?? null, leftSearches: first?.leftSearches ?? null,
      connectionCountry: first?.connectionCountry ?? null, trafficMb: first?.trafficMb ?? null, costUsd: first?.costUsd ?? null,
    } : {}),
    stopReason, trouble, earlierTrouble, record, browserClosed,
    stageFinished: row.stageFinished || close?.stageFinished === true,
  }).where(eq(linkedinReadSessions.id, row.id));

  if (words.includes("refused") && row.trouble !== "refused" && row.earlierTrouble !== "refused") {
    await extendRest(tx, restAfterRefusal(settings, now), now);
  }
  if (worse && stopReason === "authentication_required") {
    // The owner may already have reconnected after a milder report. Apply
    // the corrected rest from that sign-in and leave its connection intact.
    const [connection] = await tx.select({ at: linkedinConnection.connectedAt }).from(linkedinConnection)
      .where(eq(linkedinConnection.id, WORKSPACE_ID));
    if (connection?.at && connection.at > row.startedAt) {
      await extendRest(tx, await signInRest(tx, trouble, connection.at, settings), now);
    }
  }
  return { stopReason, trouble, worse };
}

async function extendRest(tx: Tx, rest: ReturnType<typeof restAfterSignIn>, now: Date) {
  if (!rest) return;
  const until = rest.until.toISOString();
  await tx.update(linkedinConnection).set({
    restUntil: sql`greatest(coalesce(${linkedinConnection.restUntil}, ${until}::timestamptz), ${until}::timestamptz)`,
    restCause: sql`case when ${linkedinConnection.restUntil} is not null and ${linkedinConnection.restUntil} > ${until}::timestamptz then ${linkedinConnection.restCause} else ${rest.cause} end`,
    nextReadAt: null,
    updatedAt: now,
  }).where(eq(linkedinConnection.id, WORKSPACE_ID));
}

/**
 * A sitting whose task no longer runs that attempt has ended, whatever became
 * of the worker. It is closed without numbers, so it counts as its whole
 * allowance. Every ordinary ending closes its own sitting; this catches the rest.
 */
async function closeAbandonedSessions(tx: Tx, now: Date, settings: LinkedinPacingSettings) {
  const abandoned = await tx.select().from(linkedinReadSessions).where(and(
    isNull(linkedinReadSessions.endedAt),
    sql`not exists (select 1 from ${agentTasks} where ${agentTasks.id} = ${linkedinReadSessions.taskId} and ${agentTasks.status} = 'running' and ${agentTasks.attemptCount} = ${linkedinReadSessions.attempt})`,
  )).for("update");
  for (const session of abandoned) {
    const latest = new Date(session.startedAt.getTime() + session.allowedSeconds * 1_000);
    await mergeSession(tx, session, { close: { fallbackStop: "not_reported", endedAt: latest < now ? latest : now } }, now, settings);
  }
}

/**
 * Whether the browser profile is in use or may be: a reading is running, or
 * one ended and its worker did not confirm that its browser stopped (it sent
 * no report, or its report says the stop was not confirmed). Such a browser
 * can run until the reading's time is up and a little longer, whatever else
 * the worker reported. Take `lockLinkedinReading` first.
 */
export async function readingHoldsProfile(tx: Tx, now: Date, settings: LinkedinPacingSettings = linkedinPacingSettings()) {
  await closeAbandonedSessions(tx, now, settings);
  const [held] = await tx.select({ id: linkedinReadSessions.id }).from(linkedinReadSessions).where(sql`${linkedinReadSessions.endedAt} is null
    or (${linkedinReadSessions.browserClosed} is not true and ${linkedinReadSessions.startedAt} + make_interval(secs => ${linkedinReadSessions.allowedSeconds} + ${UNCONFIRMED_BROWSER_GRACE_SECONDS}) > ${now.toISOString()}::timestamptz)`).limit(1);
  return Boolean(held);
}

/** Everything the rules need to decide about a reading at `now`. Queries run one at a time, as the driver needs inside a transaction. */
export async function readPacingInput(
  tx: Tx,
  connection: Pick<Connection, "connectedAt" | "signinConnection" | "restUntil" | "restCause" | "signinTaskId" | "signinOutcome" | "signinCleanupUntil" | "signinBrowserUntil" | "signinEarlierBrowserUntil"> | null,
  now: Date,
  settings: LinkedinPacingSettings = linkedinPacingSettings(),
): Promise<PacingInput> {
  const timeZone = await ownerTimeZone(tx);
  const reading = await readingHoldsProfile(tx, now, settings);
  const day = localDay(now, timeZone);
  const today = await tx.select().from(linkedinReadSessions).where(eq(linkedinReadSessions.localDate, day)).orderBy(asc(linkedinReadSessions.startedAt));
  const [earlier] = await tx.select().from(linkedinReadSessions).where(lt(linkedinReadSessions.localDate, day)).orderBy(desc(linkedinReadSessions.startedAt)).limit(1);
  // This calendar month's spending, added up in whole ten-thousandths of a
  // dollar (the precision costs are recorded at), so ten readings of ten cents
  // are exactly one dollar. A reading whose cost never arrived counts as a
  // cautious fixed amount.
  const [month] = await tx.select({ spent: sql<string>`coalesce(sum(round(coalesce(${linkedinReadSessions.costUsd}, ${LINKEDIN_UNREPORTED_READING_USD}::float8)::numeric * 10000)), 0)::bigint` })
    .from(linkedinReadSessions).where(and(gte(linkedinReadSessions.localDate, `${day.slice(0, 8)}01`), lt(linkedinReadSessions.localDate, firstDayOfNextMonth(day))));
  // A sign-in uses the same browser profile as a reading, so the two never
  // overlap: not while a sign-in is queued or open, and not while its browser
  // may still be running. An owner Cancel lets a new sign-in start sooner (its
  // worker stops what the cancelled one left), but a reading stops nothing, so
  // it waits for the time the cancelled sign-in's browser was given, also when
  // a later sign-in came and went without sweeping the profile.
  let signingIn = Boolean((connection?.signinCleanupUntil && connection.signinCleanupUntil > now)
    || (connection?.signinBrowserUntil && connection.signinBrowserUntil > now)
    || (connection?.signinEarlierBrowserUntil && connection.signinEarlierBrowserUntil > now));
  if (!signingIn && connection?.signinTaskId && connection.signinOutcome === null) {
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
    open: reading || signingIn,
    // A hosted browser may stop before its saved profile is available to the next one.
    profileSaveUntil: connection?.connectedAt && connection.signinConnection !== "local"
      ? new Date(connection.connectedAt.getTime() + settings.profileSaveSeconds * 1_000) : null,
    monthSpentUsd: Number(month?.spent ?? 0) / 10_000,
  };
}

/** Whether LinkedIn may be read now for this purpose, and how much. Take `lockLinkedinReading` first. */
export async function decideLinkedinRead(tx: Tx, connection: Connection, purpose: ReadPurpose, now: Date, settings: LinkedinPacingSettings = linkedinPacingSettings()): Promise<{ decision: ReadDecision; input: PacingInput }> {
  const input = await readPacingInput(tx, connection, now, settings);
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
 * Closes the sitting of a task attempt with the numbers its worker reported
 * for that attempt, when it sent any. Without them the sitting keeps no
 * numbers and counts as its whole allowance, and `fallbackStop` says how the
 * task ended. The next planned start is drawn again from the new record.
 */
export async function closeLinkedinSession(
  tx: Tx,
  task: TaskRef,
  outcome: { result?: unknown; checkpoint?: unknown; stageFinished?: boolean; fallbackStop: "not_reported" | "lease_expired" | "cancelled" | "browser_unavailable" | "app_api_error" },
  now: Date,
  settings: LinkedinPacingSettings = linkedinPacingSettings(),
) {
  const session = await sessionToUpdate(tx, task);
  if (!session) return null;
  const reports = pacesFromTask(outcome.result, outcome.checkpoint, task.attemptCount);
  const settled = await mergeSession(tx, session, {
    reports, close: { fallbackStop: outcome.fallbackStop, endedAt: now, stageFinished: outcome.stageFinished },
  }, now, settings);
  if (!session.endedAt || settled.worse || reports.some((r) => readingInDoubt(r.record))) {
    await tx.update(linkedinConnection).set({ nextReadAt: null, updatedAt: now }).where(eq(linkedinConnection.id, WORKSPACE_ID));
  }
  return settled;
}

/**
 * The finished readings of these tasks, oldest first within each task: one per
 * attempt that read LinkedIn, with the numbers on its own row. The operator's
 * task list shows them, so a reading stays visible after its task is taken up again.
 */
export async function finishedLinkedinReadings(tx: Tx, taskIds: readonly string[]) {
  const byTask: Record<string, Array<{ attempt: number; resultPages: number | null; jobPages: number | null; seconds: number | null; trafficMb: number | null; costUsd: number | null }>> = {};
  if (!taskIds.length) return byTask;
  const rows = await tx.select({
    taskId: linkedinReadSessions.taskId, attempt: linkedinReadSessions.attempt,
    resultPages: linkedinReadSessions.resultPages, jobPages: linkedinReadSessions.jobPages, seconds: linkedinReadSessions.seconds,
    trafficMb: linkedinReadSessions.trafficMb, costUsd: linkedinReadSessions.costUsd,
  }).from(linkedinReadSessions)
    .where(and(inArray(linkedinReadSessions.taskId, [...taskIds]), sql`${linkedinReadSessions.endedAt} is not null`))
    .orderBy(asc(linkedinReadSessions.attempt));
  for (const { taskId, ...reading } of rows) {
    if (taskId) (byTask[taskId] ??= []).push(reading);
  }
  return byTask;
}

/**
 * The worker saw trouble and said so while it was still reading: LinkedIn
 * signed the owner out, asked for a check or showed another account
 * (`authentication_required`), or refused, slowed down or answered with errors
 * (`source_backoff`). The sitting is marked at once, and a refusal starts its
 * rest at once, so neither depends on anything the worker manages to report
 * afterwards. The worst trouble stands: a repeat of the same word changes
 * nothing, a milder one is only kept beside it, and a worse one (a check after
 * a refusal) replaces the first, which is kept beside it. Returns whether this
 * word changed how the sitting ended. Take `lockLinkedinReading` first.
 */
export async function markSessionTrouble(tx: Tx, task: TaskRef, stop: "authentication_required" | "source_backoff", trouble: LinkedinTrouble | null, now: Date, settings: LinkedinPacingSettings = linkedinPacingSettings()) {
  const row = await sessionToUpdate(tx, task);
  return row ? (await mergeSession(tx, row, { stop: readingEnding(stop, trouble) }, now, settings)).worse : false;
}

async function sessionToUpdate(tx: Tx, task: TaskRef) {
  const [row] = await tx.select().from(linkedinReadSessions)
    .where(and(eq(linkedinReadSessions.taskId, task.id), eq(linkedinReadSessions.attempt, task.attemptCount))).for("update").limit(1);
  return row;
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
  // A sign-in stop whose kind nobody named counts as a check, the worse kind.
  const signInStop = sql`(${linkedinReadSessions.trouble} in ('challenge', 'different_account', 'signed_out') or (${linkedinReadSessions.trouble} is null and ${linkedinReadSessions.stopReason} = 'authentication_required'))`;
  const [last] = await tx.select({ trouble: linkedinReadSessions.trouble }).from(linkedinReadSessions)
    .where(and(gte(linkedinReadSessions.startedAt, since), signInStop))
    .orderBy(desc(linkedinReadSessions.startedAt)).limit(1);
  return last ? signInRest(tx, last.trouble ?? "challenge", now, settings) : null;
}

async function signInRest(tx: Tx, trouble: string | null, now: Date, settings: LinkedinPacingSettings) {
  const check = sql`(${linkedinReadSessions.trouble} in ('challenge', 'different_account') or (${linkedinReadSessions.trouble} is null and ${linkedinReadSessions.stopReason} = 'authentication_required'))`;
  const [checks] = await tx.select({ count: sql<number>`count(*)::int` }).from(linkedinReadSessions)
    .where(and(gte(linkedinReadSessions.startedAt, new Date(now.getTime() - 30 * DAY_MS)), check));
  return restAfterSignIn(settings, trouble, checks?.count ?? 0, now);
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
