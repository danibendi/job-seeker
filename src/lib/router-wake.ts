/**
 * DEV-140: keep router updates from stalling.
 *
 * Next.js 15.5 bundles a React canary (19.2.0-canary-0bdb9206-20250818) that can lose the
 * wake-up for a router update that waited on page data. The page data arrives in full, but
 * React never renders it: a tab click or link "does nothing" and the address stays put until
 * something else updates the page. Any React update makes React retry the waiting update.
 *
 * So when a navigation or form submission starts, the mounted RouterWake component
 * re-renders itself (it renders nothing) on a timer until the address changes: four times a
 * second for 30 seconds, then every five seconds. A navigation to a new address keeps going
 * for at most five minutes; an update that keeps the address (a form submission, a link to
 * the page already shown) stops after the first 30 seconds.
 */

export const FAST_EVERY_MS = 250;
export const FAST_FOR_MS = 30_000;
export const SLOW_EVERY_MS = 5_000;
export const MOVE_GIVE_UP_MS = 5 * 60_000;

/**
 * `from` is the address, without its fragment, when the wait started. The wait ends when the
 * path or query changes: an in-page anchor (a plain `#` link) can change only the fragment
 * while a navigation is still pending. A Next.js link that only changes the fragment sets
 * `target` and ends when that exact address appears.
 * `thenSubmit` marks a form submitted while a navigation was pending: Next runs it after the
 * navigations queued before it, so its own wait starts when they land or Back replaces them.
 * `navigation` marks a wait started by a navigation rather than by a form submission.
 */
type Wake = { from: string; target: string | null; startedAt: number; expectsMove: boolean; navigation: boolean; thenSubmit: boolean };

let rerender: (() => void) | null = null;
let wake: Wake | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function withoutHash(href: string): string {
  const at = href.indexOf("#");
  return at === -1 ? href : href.slice(0, at);
}

function landed(current: Wake): boolean {
  const href = window.location.href;
  return withoutHash(href) !== current.from || href === current.target;
}

function stop() {
  clearTimeout(timer);
  timer = undefined;
  wake = null;
}

function schedule() {
  clearTimeout(timer);
  if (!wake) return;
  const elapsed = Date.now() - wake.startedAt;
  timer = setTimeout(tick, elapsed < FAST_FOR_MS ? FAST_EVERY_MS : SLOW_EVERY_MS);
}

function tick() {
  timer = undefined;
  if (!wake || !rerender) return stop();
  const elapsed = Date.now() - wake.startedAt;
  // The navigation landed, or the person went elsewhere.
  if (landed(wake)) return wake.thenSubmit ? waitFor({ expectsMove: false }) : stop();
  if (elapsed >= (wake.expectsMove ? MOVE_GIVE_UP_MS : FAST_FOR_MS)) return stop();
  rerender();
  schedule();
}

function waitFor({ expectsMove, target = null, navigation = false, thenSubmit = false }: { expectsMove: boolean; target?: string | null; navigation?: boolean; thenSubmit?: boolean }) {
  if (!rerender) return stop();
  wake = { from: withoutHash(window.location.href), target, startedAt: Date.now(), expectsMove, navigation, thenSubmit };
  schedule();
}

/** Called by Next.js when a navigation starts (see src/instrumentation-client.ts). */
export function wakeAfterNavigation(href: string, navigationType: "push" | "replace" | "traverse") {
  const thenSubmit = wake?.thenSubmit ?? false;
  // Back and Forward replace any pending navigation and update the router without waiting on
  // data; a form submitted meanwhile still runs afterwards.
  if (navigationType === "traverse") return thenSubmit ? waitFor({ expectsMove: false }) : stop();
  let target: string;
  try {
    target = new URL(href, window.location.href).href;
  } catch {
    return;
  }
  // Each push or replace replaces the pending navigation, so it starts a fresh wait.
  const current = window.location.href;
  if (withoutHash(target) !== withoutHash(current)) waitFor({ expectsMove: true, navigation: true, thenSubmit });
  else if (target !== current) waitFor({ expectsMove: true, target, navigation: true, thenSubmit });
  else waitFor({ expectsMove: false, navigation: true, thenSubmit });
}

/** Called for each form submission: a server action updates the router the same way. */
export function wakeAfterSubmit() {
  if (wake && (wake.expectsMove || wake.navigation) && rerender) {
    wake.thenSubmit = true;
    // A navigation to the address already shown never changes it, so its landing cannot be
    // seen: keep helping on a navigation's longer schedule instead of 30 seconds from now.
    wake.expectsMove = true;
    return;
  }
  // Remember the submission too: a navigation started before it runs first.
  waitFor({ expectsMove: false, thenSubmit: true });
}

/** Connects the mounted RouterWake component; returns the disconnect function. */
export function connectRouterWake(render: () => void): () => void {
  rerender = render;
  return () => {
    if (rerender !== render) return;
    rerender = null;
    stop();
  };
}
