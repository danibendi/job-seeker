import "server-only";
import { and, desc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { activityLog, eventsOutbox, notificationPreferences, searchReviews, searchSettings, weeklyTargets } from "@/db/schema";
import { lockSearchSettings } from "@/lib/search-settings-store";
import { REVIEW_FIELD_LABELS, ReviewValidationError, applyReviewChanges, reviewableSettings, reviewableToPatch, type ReviewableSettings } from "@/lib/search-review";
import { UUID_PATTERN, reviewableHash, storedChanges } from "@/lib/search-review-store";
import { normalizeSchedule, type SearchSettingsValues } from "@/lib/settings";
import { DEFAULT_TIME_ZONE, isValidTimeZone, startOfWeek } from "@/lib/time";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";

export type SettingsTx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export async function emitOwnerEvent(tx: SettingsTx, type: string, payload: Record<string, unknown>, message: string, jobId?: string) {
  await tx.insert(eventsOutbox).values({ type, payload });
  await tx.insert(activityLog).values({ actor: "owner", type, payload, message, jobId });
}

export async function currentTimeZone(tx: SettingsTx) {
  const workspace = await getWorkspace(tx);
  const [row] = await tx.select({ timeZone: notificationPreferences.timeZone }).from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1);
  return row?.timeZone && isValidTimeZone(row.timeZone) ? row.timeZone : workspace.timeZone || DEFAULT_TIME_ZONE;
}

/** What Settings → General shows before a save: the time zone, follow-up days and this week's goals (null when none is stored). Takes the writer lock first. */
export async function currentGeneralSettings(tx: SettingsTx) {
  await lockSettingsWriters(tx);
  const timeZone = await currentTimeZone(tx);
  const { followUpDays } = await lockSearchSettings(tx);
  const [target] = await tx.select({ applicationsTarget: weeklyTargets.applicationsTarget, conversationsTarget: weeklyTargets.conversationsTarget }).from(weeklyTargets).where(lte(weeklyTargets.weekStart, startOfWeek(new Date(), timeZone))).orderBy(desc(weeklyTargets.weekStart)).limit(1);
  return { timeZone, followUpDays, target: target ?? null };
}

/**
 * Serializes every settings write, search-review Apply and Undo. Each takes it
 * before any row lock, so they cannot deadlock on review and settings rows, and
 * a save always sees an Apply that committed before it. Re-entrant within a
 * transaction, so Apply and Undo may take it again through persistSettings.
 */
export async function lockSettingsWriters(tx: SettingsTx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('compass:settings-write'))`);
}

/** Settings a search review can change; a later write to any of them ends that review's Undo. */
const REVIEWABLE_SETTING_KEYS = ["minimumFitScore", "targetRoles", "languages", "excludedCompanies", "excludedKeywords", "notesMd", "locations", "workModes", "remote"] as const;

/** Writes the typed settings row used directly by discovery and evaluation. */
export async function persistSettings(tx: SettingsTx, patch: Partial<SearchSettingsValues>, pace?: { applicationsTarget: number; conversationsTarget: number }, message = "Updated search settings.") {
  await lockSettingsWriters(tx);
  // Undo restores the values from before a review only until the next Search or
  // Where save, even one that ends on the applied values again. Apply and Undo
  // record their own state after this write.
  if (REVIEWABLE_SETTING_KEYS.some((key) => key in patch)) {
    await tx.update(searchReviews).set({ appliedHash: null, updatedAt: new Date() }).where(and(eq(searchReviews.status, "applied"), isNotNull(searchReviews.appliedHash)));
  }
  const merged = { ...(await lockSearchSettings(tx)), ...patch };
  const now = new Date();
  const timeZone = await currentTimeZone(tx);
  await tx.insert(searchSettings).values({ id: WORKSPACE_ID, ...merged, updatedAt: now }).onConflictDoUpdate({ target: searchSettings.id, set: { ...merged, updatedAt: now } });
  const weekStart = startOfWeek(now, timeZone);
  if (pace) {
    await tx.insert(weeklyTargets).values({ weekStart, ...pace }).onConflictDoUpdate({ target: weeklyTargets.weekStart, set: pace });
    await tx.update(weeklyTargets).set(pace).where(gte(weeklyTargets.weekStart, weekStart));
  }
  await emitOwnerEvent(tx, "settings_updated", { settings: merged, time_zone: timeZone, weekly_pace: pace ?? null }, message);
}

/**
 * Settings → Schedule: when to search, and CV suggestions. The per-search limit
 * is set in Operator → Setup, so its stored value is kept. Takes the writer
 * lock before the settings row, like every other settings write.
 */
export async function saveScheduleInTransaction(tx: SettingsTx, input: { enabled: boolean; frequency: string; time: string; days: string[]; tailorCvSuggestions: boolean }) {
  await lockSettingsWriters(tx);
  const { schedule: current } = await lockSearchSettings(tx);
  const schedule = normalizeSchedule({ enabled: input.enabled, frequency: input.frequency, time: input.time, days: input.days, maxJobs: current.maxJobs });
  if (schedule.enabled && ["weekly", "custom"].includes(schedule.frequency) && !schedule.days.length) throw new Error("Choose at least one day");
  await persistSettings(tx, { schedule, tailorCvSuggestions: input.tailorCvSuggestions }, undefined, "Updated the search schedule.");
}

/** Operator → Setup: the limit on roles saved per search is stored with the schedule; only the limit changes here. */
export async function saveMaxJobsInTransaction(tx: SettingsTx, maxJobs: number) {
  await lockSettingsWriters(tx);
  const { schedule } = await lockSearchSettings(tx);
  if (schedule.maxJobs !== maxJobs) await persistSettings(tx, { schedule: { ...schedule, maxJobs } }, undefined, "Updated the limit on roles saved per search.");
}

export async function lockSearchReviewRow(tx: SettingsTx, id: string) {
  if (!UUID_PATTERN.test(id)) throw new ReviewValidationError("This review no longer exists");
  const [review] = await tx.select().from(searchReviews).where(eq(searchReviews.id, id)).for("update").limit(1);
  if (!review) throw new ReviewValidationError("This review no longer exists");
  return review;
}

/** Applies the accepted changes of an open proposal, or marks it stale if the settings moved on. */
export async function applySearchReviewInTransaction(tx: SettingsTx, id: string, acceptedIds: readonly string[]) {
  await lockSettingsWriters(tx);
  const review = await lockSearchReviewRow(tx, id);
  if (review.status !== "proposal") throw new ReviewValidationError("This proposal is no longer open");
  const changes = storedChanges(review);
  if (!changes.some((change) => acceptedIds.includes(change.id))) throw new ReviewValidationError("Accept at least one change to apply");
  const subset = reviewableSettings(await lockSearchSettings(tx));
  if (reviewableHash(subset) !== review.basedOnHash) {
    await tx.update(searchReviews).set({ status: "stale", closedAt: new Date(), updatedAt: new Date() }).where(eq(searchReviews.id, id));
    await emitOwnerEvent(tx, "search_review_stale", { review_id: id }, "A search review proposal was not applied because the settings changed after it was made.");
    return "stale" as const;
  }
  const { settings, accepted, issue } = applyReviewChanges(subset, changes, acceptedIds);
  if (issue) throw new ReviewValidationError(`Nothing was applied: ${issue}. Accept the related changes together.`);
  const count = accepted.length;
  await persistSettings(tx, reviewableToPatch(settings), undefined, `Applied ${count} ${count === 1 ? "change" : "changes"} from a search review: ${accepted.map((change) => REVIEW_FIELD_LABELS[change.field]).join(", ")}.`);
  await tx.update(searchReviews).set({
    status: "applied", previousSettings: subset, appliedHash: reviewableHash(settings), appliedChangeIds: accepted.map((change) => change.id),
    appliedAt: new Date(), closedAt: new Date(), updatedAt: new Date(),
  }).where(eq(searchReviews.id, id));
  return "applied" as const;
}

/** Restores the settings from before an applied review while no Search or Where save has happened since. */
export async function undoSearchReviewInTransaction(tx: SettingsTx, id: string) {
  await lockSettingsWriters(tx);
  const review = await lockSearchReviewRow(tx, id);
  if (review.status !== "applied" || !review.previousSettings) throw new ReviewValidationError("These changes can no longer be undone");
  const current = await lockSearchSettings(tx);
  if (!review.appliedHash || reviewableHash(current) !== review.appliedHash) throw new ReviewValidationError("Your search settings changed since these changes were applied, so they can no longer be undone");
  const previous = review.previousSettings as unknown as ReviewableSettings;
  await persistSettings(tx, reviewableToPatch(previous), undefined, "Undid the changes from a search review.");
  await tx.update(searchReviews).set({ status: "undone", updatedAt: new Date() }).where(eq(searchReviews.id, id));
}
