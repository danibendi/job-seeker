"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { answerApplyPrompt, undoDecision } from "@/lib/actions";
import { wakeAfterSubmit } from "@/lib/router-wake";
import { guardTap, rowsMoved, watchRows } from "@/lib/tap-guard";
import type { DecisionResult } from "@/lib/review";

/** `openedAt` identifies the opening the question is about: Not yet hides only that one. */
export type ApplyPrompt = { jobId: string; title: string; company: string; openedAt: string };

type Applied = { prompt: ApplyPrompt; receipt: DecisionResult };

const FAILED = "That did not save. Try again.";

/**
 * Needs you on Home. "Did you apply?" rows come first; the other rows arrive as children.
 * An answered Applied row stays, with Undo, until Home reloads, even once nothing else needs her.
 */
export function NeedsYou({ prompts, otherCount, children }: { prompts: ApplyPrompt[]; otherCount: number; children?: React.ReactNode }) {
  const [order, setOrder] = useState<string[]>([]);
  const [applied, setApplied] = useState<Record<string, Applied>>({});
  const [answered, setAnswered] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [focusUndo, setFocusUndo] = useState<string | null>(null);

  const byId = new Map(prompts.map((prompt) => [prompt.jobId, prompt]));
  const list = [...order.filter((id) => applied[id] || byId.has(id)), ...prompts.map((prompt) => prompt.jobId).filter((id) => !order.includes(id))]
    .filter((id) => applied[id] || !answered.has(`${id}@${byId.get(id)?.openedAt}`));

  useEffect(() => {
    if (!focusUndo) return;
    document.getElementById(`undo-applied-${focusUndo}`)?.focus();
    setFocusUndo(null);
  }, [focusUndo]);

  function setFlag<T>(setter: React.Dispatch<React.SetStateAction<Record<string, T>>>, id: string, value: T | undefined) {
    setter((current) => {
      const next = { ...current };
      if (value === undefined) delete next[id]; else next[id] = value;
      return next;
    });
  }

  async function answer(prompt: ApplyPrompt, choice: "applied" | "not_yet") {
    const id = prompt.jobId;
    if (busy[id]) return;
    const shown = list;
    setFlag<boolean>(setBusy, id, true);
    setFlag<string>(setErrors, id, undefined);
    try {
      const form = new FormData();
      form.set("jobId", id);
      form.set("answer", choice);
      form.set("openedAt", prompt.openedAt);
      // A tap raises no submit event, so start the wake that lets the action's page update land (DEV-140).
      wakeAfterSubmit();
      const receipt = await answerApplyPrompt(form);
      setOrder(shown);
      if (choice === "applied") {
        if (!receipt) throw new Error("Not recorded");
        setFlag<Applied>(setApplied, id, { prompt, receipt });
        setFocusUndo(id);
        // The row shrinks and the ones under it move up; this row stays, and its Undo works at once (see guardTap).
        rowsMoved(`apply:${id}`);
      } else {
        setAnswered((current) => new Set(current).add(`${id}@${prompt.openedAt}`));
        rowsMoved();
      }
    } catch {
      setFlag<string>(setErrors, id, FAILED);
    } finally {
      setFlag<boolean>(setBusy, id, undefined);
    }
  }

  async function undo(entry: Applied) {
    const id = entry.prompt.jobId;
    if (busy[id]) return;
    setFlag<boolean>(setBusy, id, true);
    setFlag<string>(setErrors, id, undefined);
    try {
      const form = new FormData();
      form.set("receipt", entry.receipt.token);
      wakeAfterSubmit();
      await undoDecision(form);
      setFlag<Applied>(setApplied, id, undefined);
      rowsMoved();
    } catch {
      setFlag<string>(setErrors, id, FAILED);
    } finally {
      setFlag<boolean>(setBusy, id, undefined);
    }
  }

  if (list.length === 0 && otherCount === 0) return null;

  return <section className="section">
    <div className="section-head"><h2>Needs you</h2></div>
    <div className="card ny-card"><div className="list ny-list" ref={watchRows} onClickCapture={guardTap}>
      {list.map((id) => {
        const done = applied[id];
        const error = errors[id];
        if (done) {
          const { prompt } = done;
          return <div className="dya" key={id} data-row={`apply:${id}`}>
            <div className="row dya-done">
              <span className="menu-icon st-good"><Check aria-hidden /></span>
              <span style={{ minWidth: 0 }} aria-live="polite"><span className="title truncate">Applied to {prompt.company}</span><span className="meta truncate">{prompt.title}</span></span>
              <Button id={`undo-applied-${id}`} className="btn-ghost btn-sm" type="button" disabled={busy[id]} aria-label={`Undo applied to ${prompt.company}`} onClick={() => undo(done)}>Undo</Button>
            </div>
            {error && <p className="error dya-err" role="alert">{error}</p>}
          </div>;
        }
        const prompt = byId.get(id);
        if (!prompt) return null;
        return <div className="dya" key={id} role="group" aria-label={`Did you apply to ${prompt.company}?`}>
          <div className="row dya-ask">
            <span className="menu-icon"><Send aria-hidden /></span>
            <span className="dya-text">
              <span className="title">Did you apply to {prompt.company}?</span>
              <span className="meta truncate">{prompt.title}</span>
              <Link className="hit" href={`/jobs/${id}`} aria-label={`Open ${prompt.title} at ${prompt.company}`} />
            </span>
            <div className="dya-acts">
              <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} onClick={() => answer(prompt, "applied")}>Applied</Button>
              <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} onClick={() => answer(prompt, "not_yet")}>Not yet</Button>
            </div>
            {error && <p className="error dya-err" role="alert">{error}</p>}
          </div>
        </div>;
      })}
      {children}
    </div></div>
  </section>;
}
