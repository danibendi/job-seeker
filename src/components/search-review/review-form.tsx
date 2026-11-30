"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { SubmitButton } from "@/components/submit-button";
import type { SearchReviewActionResult } from "@/lib/actions";

export type ReviewAction = (form: FormData) => Promise<SearchReviewActionResult>;

/**
 * Runs a search-review action, then navigates or refreshes. Actions return
 * their own error text, which production builds would otherwise hide.
 */
export function useReviewRunner() {
  const router = useRouter();
  const [error, setError] = useState("");
  const run = useCallback(async (action: ReviewAction, form: FormData) => {
    setError("");
    try {
      const result = await action(form);
      if (!result.ok) { setError(result.error); return; }
      if (result.href) router.push(result.href);
      else router.refresh();
    } catch {
      setError("That did not work. Please retry.");
    }
  }, [router]);
  return { run, error, clearError: () => setError("") };
}

export function ReviewError({ error }: { error: string }) {
  return error ? <p className="error small" role="alert">{error}</p> : null;
}

/** A one-button form for review actions such as Retry, Undo and Dismiss. */
export function ReviewButtonForm({ action, reviewId, children, className = "btn-ghost btn-sm", pendingLabel = "…" }: {
  action: ReviewAction;
  reviewId: string;
  children: React.ReactNode;
  className?: string;
  pendingLabel?: string;
}) {
  const { run, error } = useReviewRunner();
  return <form className="review-button-form" action={(form) => run(action, form)}>
    <input type="hidden" name="reviewId" value={reviewId} />
    <SubmitButton className={className} pendingLabel={pendingLabel}>{children}</SubmitButton>
    <ReviewError error={error} />
  </form>;
}
