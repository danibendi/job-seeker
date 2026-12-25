"use client";

import { useCallback, useRef, useState } from "react";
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
  maybe: { title: "Save for later?", sub: () => "It stays in Sourced without asking again.", confirm: "Save" },
  irrelevant: { title: "Pass on this role?", sub: reasonsUse, confirm: "Pass" },
};

/**
 * Keeps a sheet open while its save is on the way: Cancel, Escape, Close and the backdrop do nothing until the answer arrives.
 * Otherwise the sheet could be dismissed and opened for another role, and the first save's answer would close that one and drop what was typed.
 */
function useCloseUnlessSaving(onClose: () => void) {
  const saving = useRef(false);
  const close = useCallback(() => { if (!saving.current) onClose(); }, [onClose]);
  return { saving, close };
}

function ReasonFields({ assistant }: { assistant: string }) {
  return <>
    <div className="cluster">{FEEDBACK_REASONS.map((reason) => <label className="chip-toggle" key={reason}><input type="checkbox" name="reasons" value={reason} /><span>{REASON_LABELS[reason]}</span></label>)}</div>
    <label className="label" htmlFor="feedback-note" style={{ marginTop: 14 }}>Note <span className="opt">optional</span></label>
    <Textarea id="feedback-note" name="note" placeholder={`Anything ${assistant} should know`} style={{ minHeight: 72 }} />
  </>;
}

export function FeedbackSheet({ jobId, verdict, assistantLabel, onClose, onDone }: { jobId: string; verdict: Verdict | null; assistantLabel?: string; onClose: () => void; onDone?: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const { saving, close } = useCloseUnlessSaving(onClose);
  const copy = verdict ? VERDICT_COPY[verdict] : null;
  const assistant = assistantLabel?.trim() || "your assistant";

  async function submit(form: FormData) {
    saving.current = true; setPending(true); setError("");
    try {
      // Null: another tab or the assistant moved the role first, so nothing was saved.
      if (!await addFeedback(form)) {
        setError("That did not save: this role has changed. Reload to see where it is now.");
        return;
      }
      onDone?.();
      onClose();
    } catch {
      setError("That did not save. Try again.");
    } finally {
      saving.current = false; setPending(false);
    }
  }

  return <Sheet open={Boolean(verdict)} onClose={close} title={copy?.title ?? ""} subtitle={copy?.sub(assistant)} initialFocus='input[type="checkbox"]'>
    {verdict && <form action={submit}>
      <input type="hidden" name="jobId" value={jobId} />
      <input type="hidden" name="verdict" value={verdict} />
      <ReasonFields assistant={assistant} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="sheet-actions"><Button className="btn-secondary" type="button" disabled={pending} onClick={close}>Cancel</Button><Button className={verdict === "irrelevant" ? "btn-night" : "btn-primary"} disabled={pending}>{pending ? "Saving…" : copy?.confirm}</Button></div>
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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const { saving, close } = useCloseUnlessSaving(onClose);
  const assistant = assistantLabel?.trim() || "your assistant";

  async function submit(form: FormData) {
    saving.current = true; setPending(true); setError("");
    try {
      const { reasons } = await addPassReasons(form);
      onSaved(reasons, Boolean(form.get("note")?.toString().trim()));
      onClose();
    } catch {
      setError("That did not save. Try again.");
    } finally {
      saving.current = false; setPending(false);
    }
  }

  return <Sheet open={Boolean(pass)} onClose={close} title="What put you off?" subtitle={reasonsUse(assistant)} initialFocus='input[type="checkbox"]'>
    {pass && <form action={submit} aria-label={`Reasons for passing on ${pass.title}`}>
      <input type="hidden" name="jobId" value={pass.jobId} />
      <input type="hidden" name="feedbackId" value={pass.feedbackId} />
      <ReasonFields assistant={assistant} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="sheet-actions"><Button className="btn-secondary" type="button" disabled={pending} onClick={close}>Cancel</Button><Button className="btn-primary" disabled={pending}>{pending ? "Saving…" : "Save"}</Button></div>
    </form>}
  </Sheet>;
}
