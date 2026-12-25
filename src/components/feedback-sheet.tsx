"use client";

import { useCallback, useRef, useState, type FormEvent } from "react";
import { addFeedback, addPassReasons } from "@/lib/actions";
import { FEEDBACK_REASONS } from "@/db/schema";
import { Sheet } from "@/components/sheet";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";

export type Verdict = "relevant" | "irrelevant" | "maybe";
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

export const REASON_LABELS: Record<FeedbackReason, string> = {
  location: "Location", seniority_too_low: "Too junior", seniority_too_high: "Too senior", domain_mismatch: "Wrong domain",
  language_requirement: "Language", salary: "Salary", company: "Company", role_type: "Role type", start_date: "Start date",
  visa: "Visa", already_applied: "Already applied", other: "Other",
};

// Searches do not read these reasons; Insights and the assistant's answers to questions do.
const reasonsUse = (assistant: string) => `Reasons show in Insights and help ${assistant} answer your questions.`;

export const VERDICT_COPY: Record<Verdict, { title: string; sub: (assistant: string) => string; confirm: string }> = {
  relevant: { title: "Shortlist this role?", sub: (assistant) => `It moves to Shortlisted. ${reasonsUse(assistant)}`, confirm: "Shortlist" },
  maybe: { title: "Save for later?", sub: () => "It moves to Saved for later without asking again.", confirm: "Save" },
  irrelevant: { title: "Pass on this role?", sub: reasonsUse, confirm: "Pass" },
};

/**
 * Saves a sheet's form and keeps the sheet steady while it does.
 * The form saves from a submit handler, not a form action: React resets a form's fields when its action ends, also after a
 * save that failed, which would drop the ticked reasons and the note before the retry. Here nothing resets them, so they
 * stay as entered until the sheet closes.
 * While the save is on the way, Cancel, Escape, Close and the backdrop do nothing. Otherwise the sheet could be dismissed
 * and opened for another role, and the first save's answer would close that one and drop what was typed.
 * `save` returns what went wrong, or null once it has saved and closed the sheet.
 */
function useSheetSave(onClose: () => void, save: (form: FormData) => Promise<string | null>) {
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  // Closing also drops the last error, so the sheet does not open on it for the next role.
  const close = useCallback(() => { if (!saving.current) { setError(""); onClose(); } }, [onClose]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    const form = new FormData(event.currentTarget);
    saving.current = true; setPending(true); setError("");
    try {
      setError(await save(form) ?? "");
    } catch {
      setError("That did not save. Try again.");
    } finally {
      saving.current = false; setPending(false);
    }
  }

  return { pending, error, close, onSubmit };
}

function SheetActions({ confirm, confirmClass, pending, onCancel }: { confirm: string; confirmClass: string; pending: boolean; onCancel: () => void }) {
  return <div className="sheet-actions">
    <Button className="btn-secondary" type="button" disabled={pending} onClick={onCancel}>Cancel</Button>
    <Button className={confirmClass} disabled={pending}>{pending ? "Saving…" : confirm}</Button>
  </div>;
}

// Reasons that only argue against a role; a shortlist does not offer them.
const AGAINST_ONLY: readonly FeedbackReason[] = ["seniority_too_low", "seniority_too_high", "domain_mismatch", "already_applied"];

function ReasonFields({ assistant, verdict }: { assistant: string; verdict?: Verdict }) {
  const reasons = verdict === "relevant" ? FEEDBACK_REASONS.filter((reason) => !AGAINST_ONLY.includes(reason)) : FEEDBACK_REASONS;
  return <>
    <div className="cluster">{reasons.map((reason) => <label className="chip-toggle" key={reason}><input type="checkbox" name="reasons" value={reason} /><span>{REASON_LABELS[reason]}</span></label>)}</div>
    <label className="label" htmlFor="feedback-note" style={{ marginTop: 14 }}>Note <span className="opt">optional</span></label>
    <Textarea id="feedback-note" name="note" placeholder={`Anything ${assistant} should know`} style={{ minHeight: 72 }} />
  </>;
}

export function FeedbackSheet({ jobId, verdict, assistantLabel, onClose, onDone }: { jobId: string; verdict: Verdict | null; assistantLabel?: string; onClose: () => void; onDone?: () => void }) {
  const copy = verdict ? VERDICT_COPY[verdict] : null;
  const assistant = assistantLabel?.trim() || "your assistant";
  const { pending, error, close, onSubmit } = useSheetSave(onClose, async (form) => {
    // Null: another tab or the assistant moved the role first, so nothing was saved.
    if (!await addFeedback(form)) return "That did not save: this role has changed. Reload to see where it is now.";
    onDone?.();
    onClose();
    return null;
  });

  return <Sheet open={Boolean(verdict)} onClose={close} title={copy?.title ?? ""} subtitle={copy?.sub(assistant)} initialFocus='input[type="checkbox"]'>
    {verdict && <form onSubmit={onSubmit}>
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="verdict" value={verdict} />
      <ReasonFields assistant={assistant} verdict={verdict} />
      {error && <p className="error" role="alert">{error}</p>}
      <SheetActions confirm={copy?.confirm ?? ""} confirmClass={verdict === "irrelevant" ? "btn-night" : "btn-primary"} pending={pending} onCancel={close} />
    </form>}
  </Sheet>;
}

/** "Add a reason" after a one-tap Pass on Home: the same reasons list, saved onto that pass. */
export function PassReasonSheet({ pass, assistantLabel, onClose, onSaved }: {
  pass: { jobId: string; feedbackId: string; title: string } | null;
  assistantLabel?: string;
  onClose: () => void;
  onSaved: (reasons: FeedbackReason[], noted: boolean) => void;
}) {
  const assistant = assistantLabel?.trim() || "your assistant";
  const { pending, error, close, onSubmit } = useSheetSave(onClose, async (form) => {
    const { reasons } = await addPassReasons(form);
    onSaved(reasons, Boolean(form.get("note")?.toString().trim()));
    onClose();
    return null;
  });

  return <Sheet open={Boolean(pass)} onClose={close} title="What put you off?" subtitle={reasonsUse(assistant)} initialFocus='input[type="checkbox"]'>
    {pass && <form onSubmit={onSubmit} aria-label={`Reasons for passing on ${pass.title}`}>
      <input type="hidden" name="jobId" value={pass.jobId} />
      <input type="hidden" name="feedbackId" value={pass.feedbackId} />
      <ReasonFields assistant={assistant} />
      {error && <p className="error" role="alert">{error}</p>}
      <SheetActions confirm="Save" confirmClass="btn-primary" pending={pending} onCancel={close} />
    </form>}
  </Sheet>;
}
