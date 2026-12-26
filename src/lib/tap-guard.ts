"use client";

/** For this long after rows move, a tap was aimed at whatever stood there before. */
export const SETTLE_MS = 500;

/**
 * Whether a tap is dropped: rows moved at `movedAt`, less than SETTLE_MS ago, so the tap was aimed at
 * the row that stood there before. A press from the keyboard (`detail` 0) is not aimed by position and
 * always counts, and so does a tap on a `spared` row: the one she just decided, which stays where it
 * was and whose Undo must work at once (see sparesRow).
 */
export function dropsTap(movedAt: number, now: number, detail: number, spared: boolean) {
  return !spared && detail !== 0 && now - movedAt < SETTLE_MS;
}

type Spared = { row: string; at: number };

/**
 * Whether `row` is the one she just decided and still spared. It is spared only from the wait her own
 * decision started, so for SETTLE_MS from then. Rows that move later (a follow-up above is finished,
 * a refresh brings one) move this row as well, and a tap on it then waits like any other.
 */
export function sparesRow(spared: Spared | null, row: string | undefined, now: number) {
  return spared !== null && row === spared.row && now - spared.at < SETTLE_MS;
}

// One time for the page, not one per list: Home's lists sit one above the other, so a row that changes in one moves the rows of the other.
let movedAt = Number.NEGATIVE_INFINITY;
let spared: Spared | null = null;

/**
 * Rows are about to move: she decided, answered or undid one. `spare` is
 * the `data-row` of the row that stays in place and keeps taking taps. Nothing is spared after an
 * undo, where the row's own buttons change under the thumb as well.
 */
export function rowsMoved(spare: string | null = null) {
  movedAt = performance.now();
  spared = spare === null ? null : { row: spare, at: movedAt };
}

/** Rows moved without her deciding one here (see watchRows). Taps wait again; nobody is newly spared. */
export function rowsShifted() {
  movedAt = performance.now();
}

/**
 * A ref for a list whose rows also come and go without this page's code deciding it: a form in a
 * row is submitted (Dismiss, Done) and the row leaves when the answer arrives, a refresh brings a
 * row, a folded run of rows opens. Whenever a row joins or leaves the list, and when the list
 * itself appears or goes, taps wait as after rowsMoved; the row she just decided keeps only what
 * is left of its own half-second.
 * It watches the list in the page, so it does not matter which component changed the rows.
 */
export function watchRows(list: HTMLElement | null) {
  if (!list) return;
  const observer = new MutationObserver(rowsShifted);
  observer.observe(list, { childList: true });
  rowsShifted();
  return () => { observer.disconnect(); rowsShifted(); };
}

/**
 * `onClickCapture` for a list, or each of its rows, that moves while she taps through it. A decided row shrinks or
 * leaves and the rows under it move up; without this a quick second tap lands on a different role
 * than the one it was aimed at, and opens or decides that one. It covers the moves this page starts
 * itself (see rowsMoved) and rows that come or go in a watched list (see watchRows).
 */
export function guardTap(event: React.MouseEvent) {
  const now = performance.now();
  const row = (event.target as Element).closest<HTMLElement>("[data-row]")?.dataset.row;
  if (!dropsTap(movedAt, now, event.detail, sparesRow(spared, row, now))) return;
  event.preventDefault();
  event.stopPropagation();
}
