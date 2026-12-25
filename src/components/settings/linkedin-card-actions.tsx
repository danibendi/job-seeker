"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { cancelLinkedinConnect, connectLinkedin } from "@/lib/actions";

const FOLLOW_UP_MS = [1_000, 3_000, 7_000];

/**
 * Refreshes the page now and again shortly after, for a button whose action changes what the card shows.
 *
 * One refresh is not enough. The router can be left holding the action's reply without rendering it
 * (seen on about one press in four over HTTP/2), and only its next update shows it. A card that is
 * waiting for a sign-in refreshes itself on a timer, but a signed-out one does not, so without these
 * follow-ups it stayed on its old state until the page was reloaded.
 */
function useRefreshAfterAction() {
  const router = useRouter();
  const timers = useRef<number[]>([]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      timers.current.forEach((timer) => window.clearTimeout(timer));
      timers.current = [];
    };
  }, []);
  return useCallback(() => {
    // The button can be gone before its action answers: the user left the page, or the card changed under it.
    // Then nothing is refreshed; a card still waiting for a sign-in refreshes itself, and any other page is none of this button's business.
    if (!mounted.current) return;
    router.refresh();
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current = FOLLOW_UP_MS.map((ms) => window.setTimeout(() => router.refresh(), ms));
  }, [router]);
}

/**
 * Connect, Sign in again and Try again all start a new hosted sign-in. Pending is plain state, as in
 * Search now, not a transition: inside a transition the refresh was held back with the action and the
 * button never left "Starting…".
 */
export function LinkedinStartButton({ label, className }: { label: string; className: string }) {
  const refresh = useRefreshAfterAction();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  return <>
    <Button type="button" className={className} disabled={pending} aria-disabled={pending} onClick={async () => {
      setError("");
      setPending(true);
      try {
        const result = await connectLinkedin();
        if (result.error) setError(result.error);
        else refresh();
      } catch {
        setError("That did not start. Please retry.");
      } finally {
        setPending(false);
      }
    }}>{pending ? "Starting…" : label}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

export function LinkedinCancelButton({ taskId }: { taskId: string }) {
  const refresh = useRefreshAfterAction();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  return <>
    <Button type="button" className="btn-secondary" disabled={pending} aria-disabled={pending} onClick={async () => {
      setError("");
      setPending(true);
      try {
        await cancelLinkedinConnect(taskId);
        refresh();
      } catch {
        setError("That did not cancel. Please retry.");
      } finally {
        setPending(false);
      }
    }}>{pending ? "Cancelling…" : "Cancel"}</Button>
    {error && <span role="status" className="status bad">{error}</span>}
  </>;
}

/** Home's "Sign in to LinkedIn again" links here; bring the card into view after the page loads. */
export function LinkedinCardAnchor() {
  useEffect(() => {
    if (window.location.hash === "#linkedin") document.getElementById("linkedin")?.scrollIntoView({ block: "start" });
  }, []);
  return null;
}
