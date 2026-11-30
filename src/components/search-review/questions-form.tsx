"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { SubmitButton } from "@/components/submit-button";
import { answerSearchReview, dismissSearchReview } from "@/lib/actions";
import { REVIEW_LIMITS, type ReviewQuestion } from "@/lib/search-review";
import { ReviewError, useReviewRunner } from "./review-form";

function Question({ question }: { question: ReviewQuestion }) {
  const [noteOpen, setNoteOpen] = useState(false);
  const inputType = question.choice === "one" ? "radio" : "checkbox";
  return <fieldset className="settings-group q">
    <legend className="q-legend"><span className="q-text">{question.text}</span><span className="tiny faint">{question.choice === "one" ? "Pick one" : "Pick one or more"}</span></legend>
    <div className="cluster q-chips">
      {question.options.map((option) => <label className="chip-toggle" key={option}>
        <input type={inputType} name={`q:${question.id}`} value={option} />
        <span>{option}</span>
      </label>)}
    </div>
    <button type="button" className={`own-link ${noteOpen ? "on" : ""}`} aria-expanded={noteOpen} onClick={() => setNoteOpen((open) => !open)}><Plus aria-hidden />Add a note</button>
    {noteOpen && <input className="field" type="text" name={`note:${question.id}`} maxLength={REVIEW_LIMITS.answerNote} aria-label={`Note for: ${question.text}`} autoFocus />}
  </fieldset>;
}

export function QuestionsForm({ reviewId, questions, assistantLabel }: { reviewId: string; questions: ReviewQuestion[]; assistantLabel: string }) {
  const { run, error, clearError } = useReviewRunner();
  return <form className="card card-pad settings-card" aria-label={`Questions from ${assistantLabel}`} onChange={clearError} action={(form) => run(answerSearchReview, form)}>
    <h2>Questions from {assistantLabel}</h2>
    <input type="hidden" name="reviewId" value={reviewId} />
    {questions.map((question) => <Question question={question} key={question.id} />)}
    <div className="settings-group">
      <label className="label" htmlFor="review-more">Anything else? <span className="opt">optional</span></label>
      <textarea id="review-more" name="anythingElse" className="field" rows={2} maxLength={REVIEW_LIMITS.anythingElse} style={{ minHeight: 64 }} />
    </div>
    <div className="settings-foot">
      <SubmitButton className="btn-primary" pendingLabel="Sending…">Send answers</SubmitButton>
      <span style={{ flex: 1 }} />
      <button type="submit" className="btn btn-ghost btn-sm" formNoValidate formAction={(form) => run(dismissSearchReview, form)}>Dismiss review</button>
    </div>
    <ReviewError error={error} />
  </form>;
}
