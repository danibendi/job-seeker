import { startOfWeek } from "@/lib/time";

/** Insights follows this many weeks, ending with the current one. */
export const INSIGHTS_WEEKS = 8;

export type WeeklyTargetRow = { weekStart: string; applicationsTarget: number };
export type WeeklyProgress = { weekStart: string; actual: number; target: number | null };

export function addDays(isoDate: string, days: number) {
  const date = new Date(`${isoDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Monday dates (yyyy-mm-dd) of the `count` weeks ending with the week containing `now` in `timeZone`, oldest first. */
export function recentWeekStarts(now: Date, timeZone: string, count = INSIGHTS_WEEKS) {
  const current = startOfWeek(now, timeZone);
  return Array.from({ length: count }, (_, index) => addDays(current, (index - count + 1) * 7));
}

/**
 * The applications target in force for a week: the latest row starting on or before it.
 * Settings writes the current week's row when the owner saves, so a target carries forward
 * until it is changed. Zero or no row means there is no target.
 */
export function targetForWeek(targets: readonly WeeklyTargetRow[], weekStart: string) {
  let inForce: WeeklyTargetRow | undefined;
  for (const row of targets) {
    if (row.weekStart <= weekStart && (!inForce || row.weekStart > inForce.weekStart)) inForce = row;
  }
  return inForce && inForce.applicationsTarget > 0 ? inForce.applicationsTarget : null;
}

/** One entry per week, with weeks that had no applications counted as zero. */
export function weeklyProgress(weekStarts: readonly string[], targets: readonly WeeklyTargetRow[], applications: ReadonlyMap<string, number>): WeeklyProgress[] {
  return weekStarts.map((weekStart) => ({ weekStart, actual: applications.get(weekStart) ?? 0, target: targetForWeek(targets, weekStart) }));
}

/** The chart has something to show when any week had an application or a target. */
export function hasWeeklyProgress(weeks: readonly WeeklyProgress[]) {
  return weeks.some((week) => week.actual > 0 || week.target !== null);
}
