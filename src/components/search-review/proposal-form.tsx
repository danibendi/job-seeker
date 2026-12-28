"use client";

import { useState } from "react";
import { ArrowRight, Check, Minus, Plus } from "lucide-react";
import { applySearchReview, dismissSearchReview } from "@/lib/actions";
import { REVIEW_FIELD_LABELS, describeReviewChange, type ReviewChange } from "@/lib/search-review";
import { REVIEW_FORM_METHOD, ReviewError, ReviewSubmit, useReviewSubmit } from "./review-form";

const ACTIONS = { apply: applySearchReview, dismiss: dismissSearchReview };

type Decision = "accept" | "skip" | undefined;

function ChangeValues({ change }: { change: ReviewChange }) {
  const shown = describeReviewChange(change);
  if (shown.kind === "score") return <div className="dchips"><span className="score sm">{shown.from}</span><ArrowRight className="faint arrow" aria-label="to" /><span className="score sm good">{shown.to}</span></div>;
  if (shown.kind === "switch") return <div className="dchips"><span className="pill dchip">{shown.from}</span><ArrowRight className="faint arrow" aria-label="to" /><span className="pill good dchip">{shown.to}</span></div>;
  if (shown.kind === "text") return <div className="dtext">
    {shown.from && <p className="drop"><span className="sr-only">Now: </span><s>{shown.from}</s></p>}
    {shown.to ? <p className="add"><span className="sr-only">Proposed: </span>{shown.to}</p> : <p className="none">No additional preferences</p>}
  </div>;
  if (shown.kind === "lines") return <div className="dtext">{shown.blocks.map((block, index) => block.tone === "drop"
    ? <p className="drop" key={index}><span className="sr-only">Now: </span><s>{block.text}</s></p>
    : block.tone === "add"
      ? <p className="add" key={index}><span className="sr-only">Proposed: </span>{block.text}</p>
      : <p className="keep" key={index}><span className="sr-only">Stays: </span>{block.text}</p>)}
  </div>;
  return <div className="dchips">{shown.chips.map((chip) => chip.tone === "drop"
    ? <span className="pill bad dchip drop" key={`d-${chip.text}`}><Minus aria-label="Remove" /><s>{chip.text}</s></span>
    : chip.tone === "add"
      ? <span className="pill good dchip" key={`a-${chip.text}`}><Plus aria-label="Add" />{chip.text}</span>
      : <span className="pill dchip" key={`k-${chip.text}`}>{chip.text}</span>)}
    {!shown.chips.length && <span className="pill dchip">None</span>}
  </div>;
}

export function ProposalForm({ reviewId, changes }: { reviewId: string; changes: ReviewChange[] }) {
  const { onSubmit, pending, error, clearError } = useReviewSubmit(ACTIONS);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const accepted = changes.filter((change) => decisions[change.id] === "accept").length;
  const decide = (id: string, decision: Exclude<Decision, undefined>) => {
    clearError();
    setDecisions((current) => ({ ...current, [id]: current[id] === decision ? undefined : decision }));
  };
  return <form className="card card-pad stack proposal" aria-label="Proposed changes" method={REVIEW_FORM_METHOD} onSubmit={onSubmit}>
    <h2>Proposed changes</h2>
    <input type="hidden" name="reviewId" value={reviewId} />
    {changes.map((change) => {
      const decision = decisions[change.id];
      return <div className={`inset ch ${decision === "skip" ? "skipped" : ""}`} key={change.id}>
        <div className="ch-body">
          <div className="overline" style={{ marginBottom: 8 }}>{REVIEW_FIELD_LABELS[change.field]}</div>
          <ChangeValues change={change} />
          <p className="small muted" style={{ marginTop: 8 }}>{change.reason}</p>
        </div>
        {decision === "accept" && <input type="hidden" name="accept" value={change.id} />}
        <div className="btn-row dec" role="group" aria-label={`Decide: ${REVIEW_FIELD_LABELS[change.field]}`}>
          <button type="button" className={`btn btn-good btn-sm ${decision === "accept" ? "on" : ""}`} aria-pressed={decision === "accept"} onClick={() => decide(change.id, "accept")}>{decision === "accept" ? <><Check aria-hidden />Accepted</> : "Accept"}</button>
          <button type="button" className={`btn btn-secondary btn-sm ${decision === "skip" ? "on" : ""}`} aria-pressed={decision === "skip"} onClick={() => decide(change.id, "skip")}>{decision === "skip" ? <><Check aria-hidden />Skipped</> : "Skip"}</button>
        </div>
      </div>;
    })}
    <div className="between apply-row">
      <ReviewSubmit action="apply" pending={pending} pendingLabel="Applying…" className="btn-primary" disabled={accepted === 0}>{accepted === 0 ? "Apply changes" : `Apply ${accepted} ${accepted === 1 ? "change" : "changes"}`}</ReviewSubmit>
      <ReviewSubmit action="dismiss" pending={pending} pendingLabel="Dismissing…" className="btn-ghost btn-sm">Dismiss review</ReviewSubmit>
    </div>
    <ReviewError error={error} />
  </form>;
}
