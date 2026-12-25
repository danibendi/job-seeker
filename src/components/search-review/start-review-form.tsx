"use client";

import { startSearchReview } from "@/lib/actions";
import { REVIEW_LIMITS } from "@/lib/search-review";
import { REVIEW_FORM_METHOD, ReviewError, ReviewSubmit, useReviewSubmit } from "./review-form";

const ACTIONS = { start: startSearchReview };

export function StartReviewForm({ flash, withNote = true, label = "Start review", className = "btn-primary" }: { flash?: string; withNote?: boolean; label?: string; className?: string }) {
  const { onSubmit, pending, error, clearError } = useReviewSubmit(ACTIONS);
  return <form className={withNote ? "settings-card-inner" : "review-button-form"} method={REVIEW_FORM_METHOD} onChange={clearError} onSubmit={onSubmit}>
    {withNote && <div>
      <label className="label" htmlFor="review-note">What has changed? <span className="opt">optional</span></label>
      <textarea id="review-note" name="note" className="field" rows={2} maxLength={REVIEW_LIMITS.note} style={{ minHeight: 64 }} />
    </div>}
    <div className="settings-foot">
      <ReviewSubmit action="start" pending={pending} pendingLabel="Starting…" className={className}>{label}</ReviewSubmit>
      {flash && <span role="status" className="status">{flash}</span>}
    </div>
    <ReviewError error={error} />
  </form>;
}
