"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { cancelLinkedinConnect, connectLinkedin } from "@/lib/actions";
import { isOffline } from "@/lib/page-refresh";
import { wakeAfterSubmit } from "@/lib/router-wake";

const FOLLOW_UP_MS = [1_000, 3_000, 7_000];

/**
 * Refreshes the page now and again shortly after, for a button whose action changes what the card shows.
 *
 * One refresh is not enough. The router can be left holding the action's reply without rendering it
 * (seen on about one press in four over HTTP/2), and only its next update shows it. A card that is
 * waiting for a sign-in refreshes itself on a timer, but a signed-out one does not, so without these
 * follow-ups it stayed on its old state until the page was reloaded.
 *
 * That is the DEV-140 stall, so each button also starts the wake (src/lib/router-wake.ts) before its
 * action: a tap raises no submit event to start it. Each refresh starts it again, because the wake
 * lasts 30 seconds and an action can answer later than that. The follow-ups stay as a second line of defence.
 */
function useRefreshAfterAction() {
  const router = useRouter();
  const timers = useRef<number[]>([]);
  const mounted = useRef(false);
  // A refresh that fell while the device was offline (see `isOffline`): a signed-out card has no timer of its own, so this one is made up when the device is back.
  const owed = useRef(false);
  const refresh = useCallback(() => {
    owed.current = isOffline(navigator);
    if (owed.current) return;
    wakeAfterSubmit(); router.refresh();
  }, [router]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      timers.current.forEach((timer) => window.clearTimeout(timer));
      timers.current = [];
    };
  }, []);
  useEffect(() => {
    const onOnline = () => { if (owed.current && mounted.current) refresh(); };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [refresh]);
  return useCallback(() => {
    // The button can be gone before its action answers: the user left the page, or the card changed under it.
    // Then nothing is refreshed; a card still waiting for a sign-in refreshes itself, and any other page is none of this button's business.
    if (!mounted.current) return;
    refresh();
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current = FOLLOW_UP_MS.map((ms) => window.setTimeout(refresh, ms));
  }, [refresh]);
}

/** Just after the last follow-up refresh: by then the card has changed, or it is not going to. */
const HOLD_AFTER_SUCCESS_MS = FOLLOW_UP_MS[FOLLOW_UP_MS.length - 1] + 1_000;

/**
 * Pending state for a button whose action changes the card. The action answers in a few
 * milliseconds but the card changes about a second later, and a button back on its own label in
 * between made the tap look lost. So after a successful action the button stays pending until the
 * card changes (and the button unmounts) or {@link HOLD_AFTER_SUCCESS_MS} pass; after an error it
 * goes back at once.
 */
function usePendingUntilCardChanges() {
  const [pending, setPending] = useState(false);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  const holdAfterSuccess = useCallback(() => {
    // The card can change, and take the button away, while the action is still answering: nothing is left to hold.
    if (!mounted.current) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { timer.current = null; setPending(false); }, HOLD_AFTER_SUCCESS_MS);
  }, []);
  return { pending, setPending, holdAfterSuccess };
}

/**
 * Connect, Sign in again and Try again all start a new hosted sign-in. Pending is plain state, as in
 * Search now, not a transition: inside a transition the refresh was held back with the action and the
 * button never left "Starting…".
 */
export function LinkedinStartButton({ label, className }: { label: string; className: string }) {
  const refresh = useRefreshAfterAction();
  const { pending, setPending, holdAfterSuccess } = usePendingUntilCardChanges();
  const [error, setError] = useState("");
  return <>
    <Button type="button" className={className} disabled={pending} aria-disabled={pending} onClick={async () => {
      setError("");
      setPending(true);
      let held = false;
      try {
        wakeAfterSubmit();
        const result = await connectLinkedin();
        if (result.error) setError(result.error);
        else { refresh(); holdAfterSuccess(); held = true; }
      } catch {
        setError("That did not start. Please retry.");
      } finally {
        if (!held) setPending(false);
      }
    }}>{pending ? "Starting…" : label}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

export function LinkedinCancelButton({ taskId }: { taskId: string }) {
  const refresh = useRefreshAfterAction();
  const { pending, setPending, holdAfterSuccess } = usePendingUntilCardChanges();
  const [error, setError] = useState("");
  return <>
    <Button type="button" className="btn-secondary" disabled={pending} aria-disabled={pending} onClick={async () => {
      setError("");
      setPending(true);
      let held = false;
      try {
        wakeAfterSubmit();
        await cancelLinkedinConnect(taskId);
        refresh();
        holdAfterSuccess();
        held = true;
      } catch {
        setError("That did not cancel. Please retry.");
      } finally {
        if (!held) setPending(false);
      }
    }}>{pending ? "Cancelling…" : "Cancel"}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

type Edges = { top: number; bottom: number };

/**
 * How far to scroll the page so the card sits between the sticky app bar and the bottom
 * navigation (`view`), with a small gap. Positive scrolls down. The card's last line comes
 * first: when the card is taller than the space, its bottom is shown and its top may go under
 * the app bar. Nothing moves when the card is already in full view, or when none of it is on
 * screen: the person has scrolled elsewhere and is reading something else.
 */
export function revealScrollDelta(card: Edges, view: Edges, gap = 12): number {
  if (card.bottom <= view.top || card.top >= view.bottom) return 0;
  if (card.top >= view.top && card.bottom <= view.bottom) return 0;
  if (card.bottom > view.bottom) return card.bottom - view.bottom + gap;
  const fits = card.bottom - card.top + 2 * gap <= view.bottom - view.top;
  return fits ? card.top - view.top - gap : 0;
}

/** The part of the window not covered by the sticky app bar or the phone's bottom navigation. */
function visibleArea(): Edges {
  const bar = document.querySelector(".appbar")?.getBoundingClientRect();
  const tabbar = document.querySelector(".tabbar")?.getBoundingClientRect();
  return {
    top: bar && bar.height > 0 ? Math.max(0, bar.bottom) : 0,
    bottom: tabbar && tabbar.height > 0 ? Math.min(window.innerHeight, tabbar.top) : window.innerHeight,
  };
}

/**
 * When the card changes to a taller state, such as from "opening the sign-in" to "waiting for you
 * to sign in", it grows downwards and its last line can end up under the bottom navigation. Then
 * bring the whole card into view, once per change of state: the card's own refreshes every few
 * seconds leave the scroll position alone.
 */
export function LinkedinCardReveal({ state }: { state: string }) {
  const marker = useRef<HTMLSpanElement>(null);
  const last = useRef<{ state: string; height: number } | null>(null);
  useEffect(() => {
    const card = marker.current?.closest("section");
    if (!card) return;
    const rect = card.getBoundingClientRect();
    const previous = last.current;
    last.current = { state, height: rect.height };
    if (!previous || previous.state === state || rect.height <= previous.height) return;
    const delta = revealScrollDelta(rect, visibleArea());
    if (delta !== 0) window.scrollBy({ top: delta });
  });
  return <span ref={marker} hidden />;
}

type Address = { location: { hash: string; pathname: string; search: string }; history: { replaceState(data: null, unused: string, url: string): void } };

/**
 * Takes #linkedin off the address without a new history entry. While the card polls, a refresh
 * that fails (a phone losing signal for a moment) makes Next.js reload the page at its own copy
 * of the address. With a fragment that "reload" is only a jump within the page, so the card froze
 * until the person reloaded by hand.
 *
 * The state is null on purpose. Next.js patches replaceState: given null it copies its own history
 * state into the entry and updates its copy of the address. Given its own state back, it would keep
 * the old address, fragment included, and put that back on the next refresh.
 */
export function forgetLinkedinFragment({ location, history }: Address) {
  if (location.hash !== "#linkedin") return false;
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  return true;
}

/**
 * Home's "Sign in to LinkedIn again" links here; bring the card into view after the page loads,
 * then forget the fragment. A frame later, so Next.js has patched replaceState on a fresh page load.
 */
export function LinkedinCardAnchor() {
  useEffect(() => {
    if (window.location.hash !== "#linkedin") return;
    document.getElementById("linkedin")?.scrollIntoView({ block: "start" });
    const frame = window.requestAnimationFrame(() => forgetLinkedinFragment(window));
    return () => window.cancelAnimationFrame(frame);
  }, []);
  return null;
}
