/**
 * The address an answer's notification opens: the role's page with the answered
 * question named, so the page can scroll to that answer and open it. Without the
 * parameter the page opens as it always does.
 */

export const ANSWER_PARAM = "answer";
/** Space left between the sticky app bar and the answer, as for in-page links. */
const GAP_BELOW_APP_BAR = 12;

export function answerHref(jobId: string, requestId: string) {
  return `/jobs/${encodeURIComponent(jobId)}?${ANSWER_PARAM}=${encodeURIComponent(requestId)}`;
}

export function answerEntryId(requestId: string) {
  return `answer-${requestId}`;
}

type Win = Pick<Window, "location" | "history" | "scrollY" | "scrollTo">;
type Doc = Pick<Document, "getElementById" | "querySelector">;

/**
 * Opens and scrolls to the answer the address names, once, and removes the
 * parameter so going back to or reloading the page behaves as usual. Does
 * nothing when the address names no answer, and only removes the parameter
 * when that question is not on the page.
 */
export function revealAnswer(win: Win, doc: Doc) {
  const url = new URL(win.location.href);
  const requestId = url.searchParams.get(ANSWER_PARAM);
  if (requestId === null) return false;
  url.searchParams.delete(ANSWER_PARAM);
  win.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  const entry = doc.getElementById(answerEntryId(requestId));
  if (!entry) return false;
  // An older question than the list shows is on the page hidden.
  entry.hidden = false;
  const details = entry.querySelector("details");
  if (details) details.open = true;
  // Measured rather than left to scroll-padding, which older Safari ignores when scrolling by script.
  const bar = doc.querySelector(".appbar");
  const barHeight = bar ? bar.getBoundingClientRect().height : 0;
  win.scrollTo(0, Math.max(0, Math.round(entry.getBoundingClientRect().top + win.scrollY - barHeight - GAP_BELOW_APP_BAR)));
  return true;
}

type FrameWin = Win & Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame">;

/**
 * Reveals the answer one frame after the page mounts, and returns how to call that off.
 * On a fresh page load, which is how a notification opens the page, a component's effect
 * runs before Next.js has patched replaceState. The browser's own replaceState would drop
 * the state Next keeps on the history entry, so a later Back would change the address but
 * not the page, and would leave Next's copy of the address with the parameter still in it.
 */
export function revealAnswerNextFrame(win: FrameWin, doc: Doc) {
  const frame = win.requestAnimationFrame(() => { revealAnswer(win, doc); });
  return () => win.cancelAnimationFrame(frame);
}
