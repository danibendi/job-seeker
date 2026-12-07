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

type Wake = { from: string; startedAt: number; expectsMove: boolean };

let rerender: (() => void) | null = null;
let wake: Wake | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function currentAddress(): string {
  return window.location.href;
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
  // The address changed: the update landed, or the person went elsewhere (Back, a newer link).
  if (currentAddress() !== wake.from) return stop();
  if (elapsed >= (wake.expectsMove ? MOVE_GIVE_UP_MS : FAST_FOR_MS)) return stop();
  rerender();
  schedule();
}

function start(expectsMove: boolean) {
  if (!rerender) return;
  const from = currentAddress();
  // A form submission during a navigation still waits for that navigation to land.
  const keepsMove = wake !== null && wake.from === from && wake.expectsMove;
  wake = { from, startedAt: Date.now(), expectsMove: expectsMove || keepsMove };
  schedule();
}

/** Called by Next.js when a push or replace navigation starts (see src/instrumentation-client.ts). */
export function wakeAfterNavigation(href: string, navigationType: "push" | "replace" | "traverse") {
  // Back and Forward update the router without waiting on data, so they cannot stall.
  if (navigationType === "traverse") return;
  let target: string;
  try {
    target = new URL(href, window.location.href).href;
  } catch {
    return;
  }
  start(target !== currentAddress());
}

/** Called for each form submission: a server action updates the router the same way. */
export function wakeAfterSubmit() {
  start(false);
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
