import "server-only";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import { getDb, hasDatabase } from "@/db";
import { agencies, feedback, jobs, jobStatusHistory, rejections, weeklyTargets, watchlistItems } from "@/db/schema";
import { getAppTimeZone } from "@/lib/data";
import { aggregateFeedbackReasons } from "@/lib/feedback-summary";
import { addDays, INSIGHTS_WEEKS, recentWeekStarts, weeklyProgress } from "@/lib/weekly-progress";

type Database = ReturnType<typeof getDb>;

/** The instant a local calendar date begins in `timeZone`. */
function localMidnight(isoDate: string, timeZone: string) {
  return sql`(${isoDate}::date::timestamp at time zone ${timeZone})`;
}

/** `weekly_targets.week_start` as yyyy-mm-dd whatever the session's DateStyle. */
export const isoWeekStart = sql<string>`to_char(${weeklyTargets.weekStart}, 'YYYY-MM-DD')`;

/** Distinct roles moved to Applied in each local Monday–Sunday week from `firstWeekStart` up to `endWeekStart`, keyed by Monday. */
export async function countApplicationsByWeek(db: Database, firstWeekStart: string, endWeekStart: string, timeZone: string) {
  const rows = await db.select({
    weekStart: sql<string>`to_char(date_trunc('week', ${jobStatusHistory.createdAt} at time zone ${timeZone}), 'YYYY-MM-DD')`,
    count: sql<number>`count(distinct ${jobStatusHistory.jobId})::int`,
  }).from(jobStatusHistory).where(and(
    eq(jobStatusHistory.toStatus, "applied"),
    gte(jobStatusHistory.createdAt, localMidnight(firstWeekStart, timeZone)),
    lt(jobStatusHistory.createdAt, localMidnight(endWeekStart, timeZone)),
  )).groupBy(sql`1`);
  return new Map(rows.map((row) => [row.weekStart, row.count]));
}

export async function getInsightsData() {
  if (!hasDatabase()) return { funnel: [], weeks: [], reasons: [], rejectionReasons: [], weekCount: INSIGHTS_WEEKS };
  const db = getDb();
  const timeZone = await getAppTimeZone();
  const weekStarts = recentWeekStarts(new Date(), timeZone);
  const first = weekStarts[0];
  const end = addDays(weekStarts[weekStarts.length - 1], 7);
  const windowStart = localMidnight(first, timeZone);
  const windowEnd = localMidnight(end, timeZone);
  const [funnel, targets, applications, reasonRows, rejectionReasons] = await Promise.all([
    db.select({ status: jobs.status, count: sql<number>`count(*)::int` }).from(jobs).groupBy(jobs.status),
    db.select({ weekStart: isoWeekStart, applicationsTarget: weeklyTargets.applicationsTarget }).from(weeklyTargets).where(lt(weeklyTargets.weekStart, end)).orderBy(asc(weeklyTargets.weekStart)),
    countApplicationsByWeek(db, first, end, timeZone),
    db.select({ reasons: feedback.reasons }).from(feedback).where(and(gte(feedback.createdAt, windowStart), lt(feedback.createdAt, windowEnd))),
    db.select({ reason: rejections.reasonCategory, count: sql<number>`count(*)::int` }).from(rejections).where(and(gte(rejections.occurredAt, windowStart), lt(rejections.occurredAt, windowEnd))).groupBy(rejections.reasonCategory).orderBy(sql`count(*) desc`),
  ]);
  return { funnel, weeks: weeklyProgress(weekStarts, targets, applications), reasons: aggregateFeedbackReasons(reasonRows), rejectionReasons, weekCount: INSIGHTS_WEEKS };
}

export async function getAgenciesData() {
  if (!hasDatabase()) return [];
  return getDb().select().from(agencies).orderBy(asc(agencies.name));
}

export async function getWatchlistData() {
  if (!hasDatabase()) return [];
  return getDb().select().from(watchlistItems).orderBy(asc(watchlistItems.label));
}
