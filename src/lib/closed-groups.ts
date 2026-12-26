/**
 * Closed, in the order shown. `recent` are the roles a posting check moved in the past week: the
 * ones Home's "moved to Closed" line counts and links to, so they come first under their own
 * heading. `rest` are the roles it moved earlier, then the person's own passes, withdrawals and
 * rejections. The order within each group stays.
 */
export function closedGroups<Item extends { job: { status: string }; movedRecently?: boolean }>(list: Item[]) {
  const recent = list.filter((item) => item.movedRecently);
  const earlier = list.filter((item) => !item.movedRecently);
  // Archived roles reach Pipeline only when a posting check moved them.
  return { recent, rest: [...earlier.filter((item) => item.job.status === "archived"), ...earlier.filter((item) => item.job.status !== "archived")] };
}
