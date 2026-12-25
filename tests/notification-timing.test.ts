/**
 * Which device is owed a message when turning a device on and queueing a message
 * overlap, against a real PostgreSQL database with the interleavings forced.
 * Runs only with an explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/notification-timing.test.ts
 *
 * The database must be migrated. The test empties push_devices and
 * push_messages, so never point it at real data.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { sql as query } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Notifications = typeof import("../src/lib/notifications");
type Messages = typeof import("../src/lib/notification-messages");
type Db = typeof import("../src/db");

const REGISTRATION_LOCK = query`select pg_advisory_xact_lock(hashtext('compass:push-devices'))`;
const EVERYTHING_ON = {
  highFitJobs: true, dailySummary: true, weeklyDigest: true, tailoringReady: true, requestAnswered: true,
  interviewReminders: true, followUpsDue: true, watchlistFindings: true, automationFailures: true, minimumFitScore: 80,
};

function subscription(name: string) {
  return { endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${name}-${randomUUID()}`, p256dh: "synthetic-key", auth: "synthetic-auth" };
}

describe.skipIf(!enabled)("notification timing on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let notifications: Notifications;
  let messages: Messages;
  let db: Db;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const name of ["DATABASE_URL", "WEB_PUSH_VAPID_PUBLIC_KEY", "WEB_PUSH_VAPID_PRIVATE_KEY"]) saved[name] = process.env[name];
    // A throwaway sender key pair: nothing is sent, the queue only needs notifications to be set up.
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" });
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = jwk.d!;
    process.env.DATABASE_URL = url;
    sql = postgres(url!, { max: 2 });
    db = await import("../src/db");
    notifications = await import("../src/lib/notifications");
    messages = await import("../src/lib/notification-messages");
  });

  afterAll(async () => {
    await sql?.end();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(async () => {
    await sql`delete from push_messages`;
    await sql`delete from push_devices`;
  });

  async function owedTo() {
    const [message] = await sql`select category, created_at, attempts, delivered_to, retry_to from push_messages`;
    const devices = await sql`select id, endpoint, scope, created_at from push_devices`;
    const owed = messages.owedDevices(
      devices.map((device) => ({ id: device.id as string, endpoint: device.endpoint as string, scope: device.scope as string, createdAt: device.created_at as Date })),
      { category: message.category, createdAt: message.created_at as Date, attempts: message.attempts as number, deliveredTo: message.delivered_to as string[], retryTo: message.retry_to as string[] },
      EVERYTHING_ON,
    );
    return owed.map((device) => device.endpoint);
  }

  const failure = () => notifications.queueFailedTaskNotification(db.getDb(), { id: randomUUID(), kind: "question", attemptCount: 1 }, "Synthetic failure.");

  it("owes a message to a device turned on while the message's transaction waited", async () => {
    const first = subscription("first");
    const late = subscription("late");
    await notifications.saveDevice(db.getDb(), first, new Date());
    await db.getDb().transaction(async (tx) => {
      // The transaction has begun: now() is fixed from here on.
      await tx.execute(query`select now(), pg_sleep(0.05)`);
      // Another connection turns a device on and commits before this transaction queues its message.
      await notifications.saveDevice(db.getDb(), late, new Date());
      await tx.execute(query`select pg_sleep(0.05)`);
      await notifications.queueFailedTaskNotification(tx, { id: randomUUID(), kind: "question", attemptCount: 1 }, "Synthetic failure.");
    });
    expect((await owedTo()).sort()).toEqual([first.endpoint, late.endpoint].sort());
  });

  it("does not owe a message to a device whose registration waited and was saved after the message", async () => {
    const first = subscription("first");
    const late = subscription("late");
    await notifications.saveDevice(db.getDb(), first, new Date());
    // Hold the lock that serializes registrations, as an earlier registration would.
    const holder = await sql.reserve();
    await holder`begin`;
    const [{ pid }] = await holder`select pg_backend_pid() as pid`;
    await holder`select pg_advisory_xact_lock(hashtext('compass:push-devices'))`;
    let registration: Promise<unknown> | undefined;
    let waiting = false;
    try {
      // This registration begins now and waits for its turn.
      registration = db.getDb().transaction(async (tx) => {
        await tx.execute(REGISTRATION_LOCK);
        return notifications.saveDevice(tx, late, new Date());
      });
      // Wait until it is blocked by the holder itself: other tests may hold or wait for locks of their own.
      for (let tries = 0; !waiting && tries < 400; tries += 1) {
        const [{ count }] = await sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and ${pid}::int = any(pg_blocking_pids(pid))`;
        waiting = count > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // The message is queued while that registration is still waiting.
      if (waiting) {
        await failure();
        await sql`select pg_sleep(0.05)`;
      }
    } finally {
      await holder`commit`;
      holder.release();
    }
    await registration;
    expect(waiting).toBe(true);
    const [{ ordered }] = await sql`select (select created_at from push_devices where endpoint = ${late.endpoint}) > (select created_at from push_messages) as ordered`;
    expect(ordered).toBe(true);
    expect(await owedTo()).toEqual([first.endpoint]);
  });
});
