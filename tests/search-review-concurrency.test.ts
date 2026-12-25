/**
 * Search-review Apply, Undo and settings saves against a real PostgreSQL
 * database, with the interleavings forced deterministically. Runs only with an
 * explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/search-review-concurrency.test.ts
 *
 * The database must be migrated. The test rewrites the owner's search settings
 * and search_reviews rows, so never point it at real data.
 */
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

type Writer = typeof import("../src/lib/settings-writer");
type Store = typeof import("../src/lib/search-review-store");
type Db = typeof import("../src/db");

describe.skipIf(!enabled)("search review settings writers on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let writer: Writer;
  let store: Store;
  let db: Db;

  const baseSettings = {
    target_roles: ["Design Program Manager"],
    work_modes: ["hybrid"],
    locations: [{ city: "London", country: "GB", radiusKm: 55 }],
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    sql = postgres(url!, { max: 2 });
    db = await import("../src/db");
    writer = await import("../src/lib/settings-writer");
    store = await import("../src/lib/search-review-store");
  });

  afterAll(async () => { await sql?.end(); });

  beforeEach(async () => {
    await sql`delete from search_reviews`;
    await sql`insert into search_settings (id) values ('owner') on conflict do nothing`;
    await sql`update search_settings set target_roles = ${baseSettings.target_roles}, work_modes = ${baseSettings.work_modes},
      locations = ${sql.json(baseSettings.locations)}, minimum_fit_score = 60, languages = '{}', excluded_companies = '{}', excluded_keywords = '{}',
      notes_md = null, remote = ${sql.json({ enabled: false, countries: [], searchLocations: [], includeWorldwide: false, includeUnspecified: false })}
      where id = 'owner'`;
  });

  async function currentReviewable() {
    const { settingsFromRow } = await import("../src/lib/data");
    const { searchSettings } = await import("../src/db/schema");
    const [row] = await db.getDb().select().from(searchSettings).limit(1);
    return settingsFromRow(row);
  }

  /** An open proposal adding on-site work, drafted from the current settings. */
  async function insertWhereProposal() {
    const basis = store.reviewableHash(await currentReviewable());
    const changes = [{ id: "c1", field: "workModes", current: ["hybrid"], proposed: ["onsite", "hybrid"], reason: "Synthetic." }];
    const [row] = await sql`insert into search_reviews (status, changes, based_on_hash) values ('proposal', ${sql.json(changes)}, ${basis}) returning id`;
    return row.id as string;
  }

  /** An earlier review whose Undo is still available. */
  async function insertAppliedReview() {
    const settings = await currentReviewable();
    const { reviewableSettings } = await import("../src/lib/search-review");
    const [row] = await sql`insert into search_reviews (status, applied_hash, previous_settings, applied_change_ids, applied_at)
      values ('applied', ${store.reviewableHash(settings)}, ${sql.json(reviewableSettings(settings) as never)}, ${sql.json(["c1"])}, now()) returning id`;
    return row.id as string;
  }

  const unchangedSearchSave = () => db.getDb().transaction((tx) => writer.persistSettings(tx, { targetRoles: [...baseSettings.target_roles] }, undefined, "Synthetic unchanged Search save."));
  const apply = (id: string) => db.getDb().transaction((tx) => writer.applySearchReviewInTransaction(tx, id, ["c1"]));
  const undo = (id: string) => db.getDb().transaction((tx) => writer.undoSearchReviewInTransaction(tx, id));

  async function waitingForSettingsLock() {
    const [{ count }] = await sql`select count(*)::int as count from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`;
    return count as number;
  }

  /** Holds the shared writer lock, queues the operations in the given order, then releases it. */
  async function inOrder<T>(operations: Array<() => Promise<T>>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('compass:settings-write'))`;
      held();
      await released;
    });
    await holding;
    const running: Array<Promise<T>> = [];
    try {
      for (const [index, operation] of operations.entries()) {
        running.push(operation());
        for (let tries = 0; await waitingForSettingsLock() < index + 1; tries += 1) {
          if (tries > 200) throw new Error("operation did not queue on the settings writer lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    } finally {
      // Always release, so a queueing failure reports its error instead of hanging.
      release();
      await holder;
    }
    return Promise.allSettled(running);
  }

  async function appliedHash(id: string) {
    const [row] = await sql`select status, applied_hash from search_reviews where id = ${id}`;
    return row as { status: string; applied_hash: string | null };
  }

  it("a Search save queued behind a Where-only Apply still ends that review's Undo", async () => {
    const id = await insertWhereProposal();
    const results = await inOrder<unknown>([() => apply(id), unchangedSearchSave]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await appliedHash(id)).toEqual({ status: "applied", applied_hash: null });
  });

  it("an Apply queued behind a Search save keeps its own Undo", async () => {
    const id = await insertWhereProposal();
    const results = await inOrder<unknown>([unchangedSearchSave, () => apply(id)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const state = await appliedHash(id);
    expect(state.status).toBe("applied");
    expect(state.applied_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("Apply and a Search save with an older applied review finish in either order without deadlock", async () => {
    for (const order of ["apply-first", "save-first"] as const) {
      await sql`delete from search_reviews`;
      const older = await insertAppliedReview();
      const id = await insertWhereProposal();
      const operations = order === "apply-first" ? [() => apply(id), unchangedSearchSave] : [unchangedSearchSave, () => apply(id)];
      const results = await inOrder<unknown>(operations);
      expect(results.map((result) => result.status), order).toEqual(["fulfilled", "fulfilled"]);
      expect((await appliedHash(older)).applied_hash, order).toBeNull();
    }
  });

  it("a Schedule save or an Operator limit save and an Apply finish in either order without deadlock", async () => {
    const scheduleSave = () => db.getDb().transaction((tx) => writer.saveScheduleInTransaction(tx, { enabled: true, frequency: "daily", time: "08:30", days: [], tailorCvSuggestions: false }));
    let limit = 20;
    const limitSave = () => db.getDb().transaction((tx) => writer.saveMaxJobsInTransaction(tx, limit += 1));
    for (const save of [scheduleSave, limitSave]) {
      for (const order of ["apply-first", "save-first"] as const) {
        await sql`delete from search_reviews`;
        await sql`update search_settings set work_modes = ${baseSettings.work_modes} where id = 'owner'`;
        const id = await insertWhereProposal();
        const results = await inOrder<unknown>(order === "apply-first" ? [() => apply(id), save] : [save, () => apply(id)]);
        expect(results.map((result) => result.status), order).toEqual(["fulfilled", "fulfilled"]);
        expect((await appliedHash(id)).status, order).toBe("applied");
      }
    }
  });

  it("Schedule and General saves keep a review's Undo", async () => {
    const id = await insertWhereProposal();
    await apply(id);
    await db.getDb().transaction((tx) => writer.persistSettings(tx, { schedule: { enabled: true, frequency: "daily", time: "08:30", days: [], maxJobs: 10 }, tailorCvSuggestions: false }, undefined, "Synthetic Schedule save."));
    await db.getDb().transaction((tx) => writer.persistSettings(tx, { followUpDays: 21 }, { applicationsTarget: 3, conversationsTarget: 2 }, "Synthetic General save."));
    const state = await appliedHash(id);
    expect(state.status).toBe("applied");
    expect(state.applied_hash).toMatch(/^[a-f0-9]{64}$/);
    await undo(id);
    expect((await appliedHash(id)).status).toBe("undone");
    const [row] = await sql`select work_modes from search_settings where id = 'owner'`;
    expect(row.work_modes).toEqual(["hybrid"]);
  });

  it("Undo queued behind a Search save is refused; Undo first restores the earlier values", async () => {
    const first = await insertWhereProposal();
    await apply(first);
    const refused = await inOrder<unknown>([unchangedSearchSave, () => undo(first)]);
    expect(refused[0].status).toBe("fulfilled");
    expect(refused[1].status).toBe("rejected");

    await sql`delete from search_reviews`;
    await sql`update search_settings set work_modes = ${baseSettings.work_modes} where id = 'owner'`;
    const second = await insertWhereProposal();
    await apply(second);
    const restored = await inOrder<unknown>([() => undo(second), unchangedSearchSave]);
    expect(restored.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const [row] = await sql`select work_modes from search_settings where id = 'owner'`;
    expect(row.work_modes).toEqual(["hybrid"]);
    expect((await appliedHash(second)).status).toBe("undone");
  });
});
