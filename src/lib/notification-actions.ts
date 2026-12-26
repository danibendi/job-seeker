"use server";

import { eq, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/db";
import { activityLog, eventsOutbox, notificationPreferences, pushDevices } from "@/db/schema";
import { isOpenAccess } from "@/lib/open-access";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";
import { ALL_NOTIFICATION_SWITCHES, DEVICE_SCOPES, FIRST_DEVICE_SWITCHES, type DeviceScope } from "@/lib/notification-messages";
import { deviceState, notificationsConfigured, otherDeviceCount, PUSH_DEVICE_COOKIE, saveDevice, sendTestNotification } from "@/lib/notifications";
import { isSupportedPushEndpoint, validPushKeys } from "@/lib/web-push";
import { WORKSPACE_ID } from "@/lib/workspace-values";

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * The stored What to send settings, as the Settings page and the actions that write them report them:
 * "1" or "0" per switch in ALL_NOTIFICATION_SWITCHES order, the two numbers, and the row's `updated_at`
 * as an ISO date ("" while nothing is stored).
 */
export type StoredPreferences = { savedAt: string; switches: string; minimumFitScore: number; interviewReminderHours: number };

const endpointSchema = z.string().min(1).max(2_000).refine(isSupportedPushEndpoint, "unsupported");
const subscriptionSchema = z.object({ endpoint: endpointSchema, p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(64) });
const scopeSchema = z.enum(DEVICE_SCOPES as [DeviceScope, ...DeviceScope[]]);

async function signedIn() {
  return isOpenAccess() || await verifySessionToken((await cookies()).get(SESSION_COOKIE)?.value);
}

function failure(error: string) {
  return { ok: false as const, error };
}

async function logDeviceEvent(tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0], type: string, payload: Record<string, unknown>, message: string) {
  await tx.insert(eventsOutbox).values({ type, payload });
  await tx.insert(activityLog).values({ actor: "owner", type, payload, message });
}

export async function getPushDeviceState(endpoint: string): Promise<Result<{ registered: boolean; scope: string }>> {
  if (!await signedIn()) return failure("Sign in again to manage notifications.");
  const parsed = endpointSchema.safeParse(endpoint);
  if (!parsed.success) return { ok: true, registered: false, scope: "all" };
  return { ok: true, ...await deviceState(parsed.data) };
}

/** `stored` is the What to send row as this registration left it when it switched the first device's four kinds on, or null when it switched nothing on. */
export async function registerPushDevice(input: { endpoint: string; p256dh: string; auth: string }): Promise<Result<{ scope: string; switchedOn: boolean; stored: StoredPreferences | null }>> {
  if (!await signedIn()) return failure("Sign in again to turn on notifications.");
  if (!notificationsConfigured()) return failure("Notifications aren’t set up yet.");
  const parsed = subscriptionSchema.safeParse(input);
  if (!parsed.success) return failure(parsed.error.issues.some((issue) => issue.message === "unsupported") ? "This browser’s notification service isn’t supported." : "This browser returned an unusable subscription. Try again.");
  if (!validPushKeys(parsed.data.p256dh, parsed.data.auth)) return failure("This browser returned an unusable subscription. Try again.");
  const now = new Date();
  const outcome = await getDb().transaction(async (tx) => {
    // Serializes registrations, so only one can be the first device.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('compass:push-devices'))`);
    const [existing] = await tx.select().from(pushDevices).where(eq(pushDevices.endpoint, parsed.data.endpoint)).limit(1);
    const device = await saveDevice(tx, parsed.data, now);
    let stored: StoredPreferences | null = null;
    if (!existing && await otherDeviceCount(tx, parsed.data.endpoint) === 0) {
      const [preferences] = await tx.select().from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1);
      if (!preferences || ALL_NOTIFICATION_SWITCHES.every((key) => !preferences[key])) {
        const values = { ...Object.fromEntries(FIRST_DEVICE_SWITCHES.map((key) => [key, true])), updatedAt: now };
        // The answer carries the row as this write left it, not the four alone: a save from elsewhere can land between the read above and this write.
        const [row] = await tx.insert(notificationPreferences).values({ id: WORKSPACE_ID, ...values }).onConflictDoUpdate({ target: notificationPreferences.id, set: values }).returning();
        stored = { savedAt: row.updatedAt.toISOString(), switches: ALL_NOTIFICATION_SWITCHES.map((key) => (row[key] ? "1" : "0")).join(""), minimumFitScore: row.minimumFitScore, interviewReminderHours: row.interviewReminderHours };
      }
    }
    const switchedOn = stored !== null;
    if (!existing) {
      await logDeviceEvent(tx, "notification_device_added", { switched_on: switchedOn ? [...FIRST_DEVICE_SWITCHES] : [] },
        switchedOn ? "Turned on notifications for a device, with high-fit roles, answers, CV suggestions and problems." : "Turned on notifications for a device.");
    }
    return { id: device.id, scope: device.scope, switchedOn, stored };
  });
  (await cookies()).set(PUSH_DEVICE_COOKIE, outcome.id, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 400 * 24 * 60 * 60 });
  if (outcome.switchedOn) revalidatePath("/settings");
  return { ok: true, scope: outcome.scope, switchedOn: outcome.switchedOn, stored: outcome.stored };
}

export async function setPushDeviceScope(endpoint: string, scope: string): Promise<Result<{ scope: string }>> {
  if (!await signedIn()) return failure("Sign in again to manage notifications.");
  const parsedEndpoint = endpointSchema.safeParse(endpoint);
  const parsedScope = scopeSchema.safeParse(scope);
  if (!parsedEndpoint.success || !parsedScope.success) return failure("That choice did not save. Try again.");
  const [device] = await getDb().update(pushDevices).set({ scope: parsedScope.data, updatedAt: new Date() })
    .where(eq(pushDevices.endpoint, parsedEndpoint.data)).returning({ scope: pushDevices.scope });
  if (!device) return failure("This device is no longer turned on. Turn it on again.");
  return { ok: true, scope: device.scope };
}

export async function removePushDevice(endpoint: string): Promise<Result<object>> {
  if (!await signedIn()) return failure("Sign in again to manage notifications.");
  const parsed = endpointSchema.safeParse(endpoint);
  if (parsed.success) {
    await getDb().transaction(async (tx) => {
      const removed = await tx.delete(pushDevices).where(eq(pushDevices.endpoint, parsed.data)).returning({ id: pushDevices.id });
      if (removed.length) await logDeviceEvent(tx, "notification_device_removed", {}, "Turned off notifications for a device.");
    });
  }
  (await cookies()).delete(PUSH_DEVICE_COOKIE);
  return { ok: true };
}

export async function sendTestPush(endpoint: string): Promise<Result<object> & { gone?: boolean }> {
  if (!await signedIn()) return failure("Sign in again to send a test.");
  const parsed = endpointSchema.safeParse(endpoint);
  if (!parsed.success) return { ...failure("This device is no longer turned on. Turn it on again."), gone: true };
  const result = await sendTestNotification(parsed.data);
  if (result.ok) return { ok: true };
  return result.gone
    ? { ...failure("This device is no longer turned on. Turn it on again."), gone: true }
    : failure("The test didn’t send. Try again in a minute.");
}
