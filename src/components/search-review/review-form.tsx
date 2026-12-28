"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { PlaceText } from "@/components/place-text";
import { Button } from "@/components/ui/button";
import type { SearchReviewActionResult } from "@/lib/actions";
import { wakeAfterSubmit } from "@/lib/router-wake";

export type ReviewAction = (form: FormData) => Promise<SearchReviewActionResult>;

/**
 * Submits a search-review form to one of its actions, then navigates or
 * refreshes. It handles submit itself instead of using a form action, because
 * React resets a form after its action even when it failed, which would clear
 * the owner's picked answers. Actions return their own error text, which
 * production builds would otherwise hide.
 *
 * Each submit button names its action with `value`; the first action is the default.
 */
export function useReviewSubmit(actions: Record<string, ReviewAction>) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const onSubmit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const name = submitter?.value && actions[submitter.value] ? submitter.value : Object.keys(actions)[0];
    const form = new FormData(event.currentTarget);
    setError("");
    setPending(name);
    try {
      const result = await actions[name](form);
      if (!result.ok) { setError(result.error); return; }
      if (result.href) router.push(result.href);
      // The submission's own wake lasts 30 seconds and the action can answer later, so the refresh starts it again (DEV-140).
      else { wakeAfterSubmit(); router.refresh(); }
    } catch {
      setError("That did not work. Please retry.");
    } finally {
      setPending(null);
    }
  }, [actions, pending, router]);
  return { onSubmit, pending, error, clearError: () => setError("") };
}

const noSubscription = () => () => {};

/** False in the server-rendered page and until this script runs in the browser. */
function useHydrated() {
  return useSyncExternalStore(noSubscription, () => true, () => false);
}

/**
 * What every review form carries. Until its script runs, a form would submit
 * natively: `post` keeps a note or answers out of the address (and so out of
 * access logs and browser history), and the buttons stay disabled until then.
 */
export const REVIEW_FORM_METHOD = "post";

/** A submit button for one named action of a review form. Disabled until the page script can handle the submit. */
export function ReviewSubmit({ action, pending, pendingLabel, className, disabled, children }: {
  action: string;
  pending: string | null;
  pendingLabel: string;
  className: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const ready = useHydrated();
  const inactive = !ready || pending !== null || Boolean(disabled);
  return <Button type="submit" name="_action" value={action} className={className} disabled={inactive} aria-disabled={inactive}>
    {pending === action ? pendingLabel : children}
  </Button>;
}

/** Inline action error, scrolled into view so it is seen below a long form on a phone. A screen it names is a link. */
export function ReviewError({ error }: { error: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }, [error]);
  return error ? <p ref={ref} className="error small" role="alert"><PlaceText text={error} /></p> : null;
}

/** A one-button form for review actions such as Retry, Undo and Dismiss. */
export function ReviewButtonForm({ action, reviewId, children, className = "btn-ghost btn-sm", pendingLabel = "…" }: {
  action: ReviewAction;
  reviewId: string;
  children: React.ReactNode;
  className?: string;
  pendingLabel?: string;
}) {
  const { onSubmit, pending, error } = useReviewSubmit({ run: action });
  return <form className="review-button-form" method={REVIEW_FORM_METHOD} onSubmit={onSubmit}>
    <input type="hidden" name="reviewId" value={reviewId} />
    <ReviewSubmit action="run" pending={pending} pendingLabel={pendingLabel} className={className}>{children}</ReviewSubmit>
    <ReviewError error={error} />
  </form>;
}
