"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { SearchReviewActionResult } from "@/lib/actions";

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
      else router.refresh();
    } catch {
      setError("That did not work. Please retry.");
    } finally {
      setPending(null);
    }
  }, [actions, pending, router]);
  return { onSubmit, pending, error, clearError: () => setError("") };
}

/** A submit button for one named action of a review form. */
export function ReviewSubmit({ action, pending, pendingLabel, className, disabled, children }: {
  action: string;
  pending: string | null;
  pendingLabel: string;
  className: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const busy = pending !== null;
  return <Button type="submit" name="_action" value={action} className={className} disabled={busy || disabled} aria-disabled={busy || disabled}>
    {pending === action ? pendingLabel : children}
  </Button>;
}

/** Inline action error, scrolled into view so it is seen below a long form on a phone. `children` can show the same text with a link in it. */
export function ReviewError({ error, children }: { error: string; children?: React.ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }, [error]);
  return error ? <p ref={ref} className="error small" role="alert">{children ?? error}</p> : null;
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
  return <form className="review-button-form" onSubmit={onSubmit}>
    <input type="hidden" name="reviewId" value={reviewId} />
    <ReviewSubmit action="run" pending={pending} pendingLabel={pendingLabel} className={className}>{children}</ReviewSubmit>
    <ReviewError error={error} />
  </form>;
}
