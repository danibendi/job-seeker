/**
 * A role without a fit score passes any minimum: its fit is unknown, not low, and Home counts it
 * among the roles to review (getTodayData's visibleFilter).
 */
export function passesFitFilter(fitScore: number | null, min: number) {
  return fitScore === null || fitScore >= min;
}
