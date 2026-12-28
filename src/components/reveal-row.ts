/**
 * After a site is added on the Watchlist, its new row usually lands below the
 * visible part of a phone screen, so nothing showed that the save worked
 * (DEV-132). These helpers bring that one row into view and tint it briefly.
 */

/** Class that tints a row for a moment; styled in globals.css. */
export const JUST_ADDED_CLASS = "just-added";
/** How long the tint stays: the length of its fade in globals.css. */
export const JUST_ADDED_MS = 2800;
/** How long to wait for the saved row to appear before giving up quietly. */
const WAIT_MS = 10_000;

/** The element id of a Watchlist row, from the saved site's own id. */
export function watchlistRowId(sourceId: string) {
  return `watchlist-source-${sourceId}`;
}

/** The Watchlist tab to show after adding a site of `saved` type while `current` is shown, or null to stay. */
export function watchlistTabAfterAdd(current: string, saved: string) {
  return current === saved ? null : `/watchlist?kind=${encodeURIComponent(saved)}`;
}

type RevealEnv = {
  document: Pick<Document, "getElementById" | "body">;
  window: Pick<Window, "setTimeout" | "clearTimeout" | "matchMedia"> & { MutationObserver: typeof MutationObserver };
};

/**
 * Waits for the element with `elementId` to be rendered (the list refreshes
 * after the save), then scrolls it to the middle of the screen, clear of the
 * sticky app bar and the bottom navigation, moves focus to its heading without
 * scrolling again, and tints it for {@link JUST_ADDED_MS}. Runs once; it is not
 * tied to a component, so it survives the page re-rendering or switching tab.
 * Returns a function that stops waiting.
 */
export function revealWhenRendered(elementId: string, env: RevealEnv = { document, window }) {
  const { document: doc, window: win } = env;
  let observer: MutationObserver | null = null;
  let timer: number | null = null;
  let done = false;
  const stop = () => {
    done = true;
    observer?.disconnect();
    observer = null;
    if (timer !== null) win.clearTimeout(timer);
    timer = null;
  };
  const reveal = () => {
    if (done) return true;
    const row = doc.getElementById(elementId);
    if (!row) return false;
    stop();
    const reduced = win.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    row.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    row.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
    row.classList.add(JUST_ADDED_CLASS);
    win.setTimeout(() => row.classList.remove(JUST_ADDED_CLASS), JUST_ADDED_MS);
    return true;
  };
  if (reveal()) return stop;
  observer = new win.MutationObserver(() => { reveal(); });
  observer.observe(doc.body, { childList: true, subtree: true });
  timer = win.setTimeout(stop, WAIT_MS);
  return stop;
}

type Edges = { top: number; bottom: number };

/**
 * How far to scroll (positive is down) so a Watchlist row just opened shows whole between the
 * app bar and the phone's bottom navigation (`view`): opening a row near the bottom of the screen
 * showed only its first line. Nothing moves while its end is already in view. A row taller than
 * the space brings its top to just under the app bar instead.
 */
export function openedRowScrollDelta(row: Edges, view: Edges, gap = 12) {
  if (row.bottom <= view.bottom) return 0;
  const fits = row.bottom - row.top + 2 * gap <= view.bottom - view.top;
  return fits ? row.bottom - view.bottom + gap : row.top - view.top - gap;
}
