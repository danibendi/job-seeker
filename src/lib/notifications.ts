import "server-only";

import { and, asc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { after } from "next/server";
import { getDb } from "@/db";
import { activityLog, agentExecutionSettings, agentTasks, agentWorkerContacts, agentWorkerPauses, companies, cvTailorings, eventsOutbox, jobs, notificationPreferences, pushDevices, pushMessages, requests, watchlistItems } from "@/db/schema";
import {
  afterDelivery,
  ALL_NOTIFICATION_SWITCHES,
  answerNotification,
  deliveryOptions,
  failedTaskNotification,
  LINKEDIN_SIGNED_OUT_NOTIFICATION,
  owedDevices,
  pausedWorkerNotification,
  searchNotification,
  tailoringNotification,
  TEST_NOTIFICATION,
  waitingTaskNotification,
  watchlistNotification,
  type ComposedNotification,
  type NotificationCategory,
  type NotificationSwitches,
} from "@/lib/notification-messages";
import { activityOffersResume } from "@/lib/assistant-status";
import type { StoredPreferences } from "@/lib/notification-actions";
import { supportedExecutor } from "@/lib/executor-options";
import { workerRegistry } from "@/lib/worker-auth";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";
import { sendPush, vapidConfig, type PushSendResult } from "@/lib/web-push";

type Database = ReturnType<typeof getDb>;
type Store = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Remembers which registration belongs to this browser, so signing out removes it. */
export const PUSH_DEVICE_COOKIE = "job_seeker_push_device";

/** A finished search waits at most this long for its roles to be scored. */
export const SEARCH_SCORE_WAIT_MS = 60 * 60 * 1000;
const CLAIM_LEASE_MS = 2 * 60 * 1000;
/** How often a search still being scored is looked at again. */
const SEARCH_RECHECK_MS = 60 * 1000;
/** One dispatch stops claiming after this, well inside a request's lifetime. */
const DISPATCH_BUDGET_MS = 30 * 1000;
/** Older undelivered news is dropped rather than sent late. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const KEEP_SENT_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH = 20;
const ACTIVE = ["queued", "running", "waiting_for_user"] as const;

const DEFAULT_SWITCHES: NotificationSwitches = {
  highFitJobs: false, dailySummary: false, weeklyDigest: false, tailoringReady: false, requestAnswered: false,
  interviewReminders: false, followUpsDue: false, watchlistFindings: false, automationFailures: false, minimumFitScore: 80,
};

export function notificationsConfigured() {
  return vapidConfig() !== null;
}

async function readSwitches(store: Store): Promise<NotificationSwitches> {
  const [row] = await store.select().from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1);
  if (!row) return DEFAULT_SWITCHES;
  return { ...Object.fromEntries(ALL_NOTIFICATION_SWITCHES.map((key) => [key, row[key]])), minimumFitScore: row.minimumFitScore } as NotificationSwitches;
}

/**
 * Records one message in the caller's transaction. Its key makes a retried
 * event queue it only once. Nothing is recorded while notifications are not
 * set up or no device has turned them on.
 */
async function queue(store: Store, key: string, message: ComposedNotification | { category: "search"; requestId: string; readyBy: Date }) {
  if (!notificationsConfigured()) return;
  const [device] = await store.select({ id: pushDevices.id }).from(pushDevices).limit(1);
  if (!device) return;
  // The time of the event, not the column default: now() is when the transaction began, which
  // can be before a device turned notifications on, and that device would then miss this message.
  const createdAt = sql<Date>`clock_timestamp()`;
  await store.insert(pushMessages).values("readyBy" in message
    ? { messageKey: key, createdAt, category: "search", requestId: message.requestId, readyBy: message.readyBy }
    : { messageKey: key, createdAt, category: message.category, title: message.title, body: message.body, url: message.url },
  ).onConflictDoNothing({ target: pushMessages.messageKey });
}

/**
 * Adds a browser's device, or refreshes the keys of one already known. A new device is timed
 * from this insert, not from the start of its transaction (the column default): a registration
 * that waited for its turn must not be owed messages queued while it waited.
 */
export async function saveDevice(store: Store, subscription: { endpoint: string; p256dh: string; auth: string }, now: Date) {
  const [device] = await store.insert(pushDevices).values({ ...subscription, createdAt: sql<Date>`clock_timestamp()` })
    .onConflictDoUpdate({ target: pushDevices.endpoint, set: { p256dh: subscription.p256dh, auth: subscription.auth, updatedAt: now } })
    .returning({ id: pushDevices.id, scope: pushDevices.scope });
  return device;
}

/** A search's final chunk finished. Its message is composed once its roles are scored. */
export async function queueSearchNotification(store: Store, requestId: string, now: Date) {
  await queue(store, `search:${requestId}`, { category: "search", requestId, readyBy: new Date(now.getTime() + SEARCH_SCORE_WAIT_MS) });
}

export async function queueAnswerNotification(store: Store, requestId: string) {
  const [request] = await store.select({ text: requests.text, jobId: requests.jobId, purpose: requests.purpose }).from(requests).where(eq(requests.id, requestId)).limit(1);
  if (!request || request.purpose !== "question") return;
  const workspace = await getWorkspace(store);
  await queue(store, `answer:${requestId}`, answerNotification(workspace.assistantLabel, request.text, request.jobId, requestId));
}

export async function queueTailoringNotification(store: Store, tailoringId: string) {
  const [row] = await store.select({ changes: cvTailorings.changes, title: jobs.title, company: companies.name })
    .from(cvTailorings).innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id))
    .where(eq(cvTailorings.id, tailoringId)).limit(1);
  if (!row) return;
  // One message per saved proposal. A retried tool call saves no second proposal (the role
  // already has one open), and a new proposal after a dismissed one is news even if it reads the same.
  await queue(store, `tailoring:${tailoringId}`, tailoringNotification(tailoringId, row.changes.length, { title: row.title, company: row.company }));
}

/**
 * One message per accepted change of findings. The caller has already compared
 * them with the previous findings under a row lock, so the key names this check:
 * findings that change back to an earlier text are news again.
 */
export async function queueWatchlistNotification(store: Store, itemId: string, findingsMd: string, checkedAt: Date) {
  const [item] = await store.select({ label: watchlistItems.label }).from(watchlistItems).where(eq(watchlistItems.id, itemId)).limit(1);
  if (!item || !findingsMd.trim()) return;
  await queue(store, `watchlist:${itemId}:${checkedAt.toISOString()}`, watchlistNotification(item.label, findingsMd));
}

/** Work the owner asked for reports problems; a failing evaluation shows in its search. */
function reportsProblems(kind: string) {
  return kind === "search" || kind === "question" || kind === "cv_tailor";
}

export async function queueFailedTaskNotification(store: Store, task: { id: string; kind: string; attemptCount: number }, error: string) {
  if (!reportsProblems(task.kind)) return;
  await queue(store, `failed:${task.id}:${task.attemptCount}`, failedTaskNotification(task.kind, error));
}

export async function queueWaitingTaskNotification(store: Store, task: { id: string; kind: string; attemptCount: number }, message: string, linkedinSignIn: boolean) {
  if (!reportsProblems(task.kind)) return;
  await queue(store, `waiting:${task.id}:${task.attemptCount}`, waitingTaskNotification(task.kind, message, linkedinSignIn));
}

/** One message per sign-out: the connection stays signed out until the owner signs in again. */
export async function queueLinkedinSignedOutNotification(store: Store, signedOutAt: Date) {
  await queue(store, `linkedin-signed-out:${signedOutAt.toISOString()}`, LINKEDIN_SIGNED_OUT_NOTIFICATION);
}

/** One message per pause: a worker stays paused until the owner resumes it. */
export async function queuePausedWorkerNotification(store: Store, pause: { workerId: string; reason: string; pausedAt: Date }) {
  const workspace = await getWorkspace(store);
  const resumeInActivity = pause.reason === "usage_limit" && await activityResumes(store, pause.pausedAt);
  await queue(store, `paused:${pause.workerId}:${pause.pausedAt.toISOString()}`, pausedWorkerNotification(workspace.assistantLabel, pause.reason, resumeInActivity));
}

/** Whether Activity offers Resume with the pauses as this transaction leaves them. */
async function activityResumes(store: Store, now: Date) {
  let registeredWorkers: ReturnType<typeof workerRegistry>;
  try {
    registeredWorkers = workerRegistry();
  } catch {
    // Invalid worker configuration: Activity shows no assistant to resume.
    return false;
  }
  const [execution] = await store.select({ search: agentExecutionSettings.searchExecutor, evaluation: agentExecutionSettings.evaluationExecutor })
    .from(agentExecutionSettings).where(eq(agentExecutionSettings.id, WORKSPACE_ID)).limit(1);
  const workerPauses = await store.select().from(agentWorkerPauses);
  const workerContacts = await store.select().from(agentWorkerContacts);
  const search = supportedExecutor(execution?.search);
  const evaluation = supportedExecutor(execution?.evaluation);
  return activityOffersResume({ now, chosenExecutors: [search, evaluation], executorAssignments: { search, evaluation }, registeredWorkers, workerContacts, workerPauses });
}

type Message = typeof pushMessages.$inferSelect;
type Device = typeof pushDevices.$inferSelect;

/** Composes a waiting search summary, or reports that its roles are still being scored. */
async function composeSearch(db: Database, message: Message, switches: NotificationSwitches, now: Date): Promise<ComposedNotification | null | "wait"> {
  if (!message.requestId) return null;
  const chunks = await db.select({ id: agentTasks.id, status: agentTasks.status, linkedinSitting: sql<boolean>`coalesce(${agentTasks.payload}->'linkedinSitting' = 'true'::jsonb, false)` }).from(agentTasks)
    .where(and(eq(agentTasks.requestId, message.requestId), eq(agentTasks.kind, "search")));
  if (!chunks.length) return null;
  const evaluations = await db.select({ id: agentTasks.id, status: agentTasks.status }).from(agentTasks)
    .where(and(eq(agentTasks.kind, "linkedin_evaluate"), inArray(agentTasks.parentTaskId, chunks.map((chunk) => chunk.id))));
  const scoring = [...chunks, ...evaluations].some((task) => (ACTIVE as readonly string[]).includes(task.status));
  if (scoring && message.readyBy && message.readyBy > now) return "wait";
  const taskIds = [...chunks, ...evaluations].map((task) => task.id);
  const found = await db.select({ id: jobs.id, title: jobs.title, company: companies.name, fitScore: jobs.fitScore })
    .from(activityLog).innerJoin(jobs, eq(activityLog.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id))
    .where(and(eq(activityLog.type, "job_discovered"), inArray(sql<string>`${activityLog.payload}->>'task_id'`, taskIds)));
  // A planned LinkedIn reading that found nothing new stays silent; with roles it notifies as any search does.
  return searchNotification(found, switches, { quietWhenEmpty: chunks.every((chunk) => chunk.linkedinSitting) });
}

function payload(message: Pick<ComposedNotification, "title" | "body" | "url">, tag?: string) {
  return { title: message.title, ...(message.body ? { body: message.body } : {}), url: message.url, ...(tag ? { tag } : {}) };
}

async function deliverTo(devices: Device[], message: ComposedNotification, tag?: string, fetcher?: typeof fetch) {
  const config = vapidConfig();
  if (!config || !devices.length) return { delivered: [] as string[], gone: [] as string[], transient: [] as string[] };
  const results: PushSendResult[] = await Promise.all(devices.map((device) => sendPush(device, payload(message, tag), config, { ...deliveryOptions(message.category), fetcher })));
  const delivered: string[] = [];
  const gone: string[] = [];
  const transient: string[] = [];
  devices.forEach((device, index) => {
    const result = results[index];
    if (result.ok) delivered.push(device.id);
    else {
      (result.gone ? gone : transient).push(device.id);
      // Status only: an endpoint is a delivery capability and is never logged.
      console.warn("[notifications] the push service refused a message", { status: result.status, removed: result.gone });
    }
  });
  // Bookkeeping only. A failure here must not hide which devices already accepted
  // the message, or a later dispatch would send it to them again.
  const db = getDb();
  try {
    if (gone.length) await db.delete(pushDevices).where(inArray(pushDevices.id, gone));
    if (delivered.length) await db.update(pushDevices).set({ lastDeliveredAt: new Date() }).where(inArray(pushDevices.id, delivered));
  } catch (error) {
    console.warn("[notifications] could not update device records after a send", { code: safeCode(error) });
  }
  return { delivered, gone, transient };
}

/** Claims the oldest message that is due, for one short lease. */
async function claimNext(db: Database, now: Date) {
  const due = and(
    isNull(pushMessages.sentAt),
    or(isNull(pushMessages.claimedAt), lt(pushMessages.claimedAt, new Date(now.getTime() - CLAIM_LEASE_MS))),
    or(isNull(pushMessages.nextAttemptAt), lte(pushMessages.nextAttemptAt, now)),
  );
  // Oldest by the time it became due: a deferred message goes behind anything queued meanwhile.
  const next = db.select({ id: pushMessages.id }).from(pushMessages).where(due)
    .orderBy(sql`coalesce(${pushMessages.nextAttemptAt}, ${pushMessages.createdAt})`, asc(pushMessages.createdAt)).limit(1).for("update", { skipLocked: true });
  // A scalar subquery runs once; `IN (… LIMIT 1 …)` may run per row and claim several.
  const [message] = await db.update(pushMessages).set({ claimedAt: now }).where(and(due, sql`${pushMessages.id} = (${next})`)).returning();
  return message;
}

/**
 * Sends the messages that are due. Safe to run concurrently: each message is
 * claimed just before it is sent, for a lease far longer than one send, and a
 * crashed sender's claim expires. A search still being scored, or a message
 * waiting to retry, steps aside until its next attempt time.
 */
export async function dispatchNotifications(options: { now?: Date; fetcher?: typeof fetch } = {}) {
  if (!notificationsConfigured()) return { sent: 0, waiting: 0 };
  const db = getDb();
  const clock = () => options.now ?? new Date();
  const started = Date.now();
  await db.delete(pushMessages).where(lt(pushMessages.sentAt, new Date(clock().getTime() - KEEP_SENT_MS)));
  let sent = 0;
  let waiting = 0;
  for (let count = 0; count < BATCH && Date.now() - started < DISPATCH_BUDGET_MS; count += 1) {
    const now = clock();
    const message = await claimNext(db, now);
    if (!message) break;
    // Read again for every message, so a device turned off meanwhile gets nothing more.
    const [switches, devices] = await Promise.all([readSwitches(db), db.select().from(pushDevices)]);
    const finish = (values: Partial<Message>) => db.update(pushMessages).set(values).where(and(eq(pushMessages.id, message.id), eq(pushMessages.claimedAt, now)));
    let composed: ComposedNotification | null;
    if (message.category === "search" && !message.title) {
      const result = await composeSearch(db, message, switches, now);
      if (result === "wait") {
        waiting += 1;
        await finish({ claimedAt: null, nextAttemptAt: new Date(now.getTime() + SEARCH_RECHECK_MS) });
        continue;
      }
      composed = result;
    } else {
      composed = message.title ? { category: message.category as NotificationCategory, title: message.title, body: message.body, url: message.url ?? "/" } : null;
    }
    // A search is timed from when its summary was due, on every attempt: after the first
    // send its row carries the composed category, no longer "search".
    const age = now.getTime() - (message.readyBy ?? message.createdAt).getTime();
    if (!composed || age > STALE_AFTER_MS) {
      await finish({ sentAt: now });
      continue;
    }
    const owed = owedDevices(devices, { ...message, category: composed.category }, switches);
    const outcome = await deliverTo(owed, composed, undefined, options.fetcher);
    const next = afterDelivery({ attempts: message.attempts, deliveredTo: message.deliveredTo }, outcome, now);
    await finish({
      category: composed.category, title: composed.title, body: composed.body, url: composed.url,
      attempts: next.attempts, deliveredTo: next.deliveredTo, retryTo: next.retryTo, delivered: next.deliveredTo.length,
      ...(next.done ? { sentAt: now } : { claimedAt: null, nextAttemptAt: next.nextAttemptAt }),
    });
    if (next.done) sent += 1;
  }
  return { sent, waiting };
}

function safeCode(error: unknown) {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[0-9A-Za-z_]{1,32}$/.test(code) ? code : "unavailable";
}

/** Sends queued messages after the current response, without delaying it. */
export function scheduleNotificationDispatch() {
  if (!notificationsConfigured()) return;
  const run = () => dispatchNotifications().then(() => undefined, (error) => {
    console.warn("[notifications] dispatch failed", { code: safeCode(error) });
  });
  try {
    after(run);
  } catch {
    // Outside a request (scripts and tests) there is no response to wait for.
    void run();
  }
}

export type DeviceState = { registered: boolean; scope: string };

export async function deviceState(endpoint: string): Promise<DeviceState> {
  const [device] = await getDb().select({ scope: pushDevices.scope }).from(pushDevices).where(eq(pushDevices.endpoint, endpoint)).limit(1);
  return device ? { registered: true, scope: device.scope } : { registered: false, scope: "all" };
}

export async function sendTestNotification(endpoint: string, fetcher?: typeof fetch) {
  const [device] = await getDb().select().from(pushDevices).where(eq(pushDevices.endpoint, endpoint)).limit(1);
  if (!device) return { ok: false as const, gone: true };
  const outcome = await deliverTo([device], TEST_NOTIFICATION, "test", fetcher);
  return outcome.delivered.length ? { ok: true as const, gone: false } : { ok: false as const, gone: outcome.gone.length > 0 };
}

/** What the What to send row holds, as the Settings page and the actions that write it report it. */
export function storedReport(row: typeof notificationPreferences.$inferSelect): StoredPreferences {
  return { savedAt: row.updatedAt.toISOString(), switches: ALL_NOTIFICATION_SWITCHES.map((key) => (row[key] ? "1" : "0")).join(""), minimumFitScore: row.minimumFitScore, interviewReminderHours: row.interviewReminderHours };
}

/**
 * Writes the What to send row and returns it as stored. The database sets the row's time while it
 * holds the row, always later than the time the row held before. A page shows the newest report of
 * the row it has seen, and two saves can be stored in the other order than they started: with a time
 * taken before the write, the save stored last could carry the earlier time and a page would never
 * show it.
 */
export async function writePreferences(store: Store, values: Partial<Omit<typeof notificationPreferences.$inferInsert, "id" | "updatedAt">>) {
  const [row] = await store.insert(notificationPreferences)
    .values({ id: WORKSPACE_ID, ...values, updatedAt: sql`clock_timestamp()` })
    .onConflictDoUpdate({ target: notificationPreferences.id, set: { ...values, updatedAt: sql`greatest(clock_timestamp(), ${notificationPreferences.updatedAt} + interval '1 millisecond')` } })
    .returning();
  return row;
}

export async function otherDeviceCount(store: Store, endpoint: string) {
  const [row] = await store.select({ count: sql<number>`count(*)::int` }).from(pushDevices).where(ne(pushDevices.endpoint, endpoint));
  return row?.count ?? 0;
}

/**
 * Signing out stops messages to the browser that signed out. The id comes from
 * that browser's own httpOnly cookie; removal only ever reduces notifications.
 */
export async function removeDeviceById(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
  await getDb().transaction(async (tx) => {
    const removed = await tx.delete(pushDevices).where(eq(pushDevices.id, id)).returning({ id: pushDevices.id });
    if (!removed.length) return;
    await tx.insert(eventsOutbox).values({ type: "notification_device_removed", payload: { reason: "signed_out" } });
    await tx.insert(activityLog).values({ actor: "owner", type: "notification_device_removed", payload: { reason: "signed_out" }, message: "Turned off notifications for a device that signed out." });
  });
}
