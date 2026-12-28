"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, Minus } from "lucide-react";
import { wakeAfterSubmit } from "@/lib/router-wake";
import { guardTap, rowsMoved } from "@/lib/tap-guard";
import { PassReasonSheet, REASON_LABELS, type FeedbackReason, type Verdict } from "@/components/feedback-sheet";
import { Score } from "@/components/score";
import { Button } from "@/components/ui/button";
import { addFeedback, undoDecision } from "@/lib/actions";
import type { DecisionResult, ReviewReason } from "@/lib/review";

export type ReviewRow = {
  id: string;
  title: string;
  company: string;
  initials: string;
  meta: string;
  fitScore: number | null;
  reasons: ReviewReason[];
  /** A warning about the role's posting, such as how long since it was seen open (DEV-129). */
  posting?: string | null;
};

/** `explained`: reasons or a note were saved; Add a reason then goes, so a second save cannot wipe the note. */
type Decision = { row: ReviewRow; verdict: Verdict; receipt: DecisionResult; reasons: FeedbackReason[]; explained?: boolean };

const OUTCOME: Record<Verdict, string> = { relevant: "Shortlisted", maybe: "Saved for later", irrelevant: "Passed" };
const FAILED = "That did not save. Try again.";
// The notice under the list: the link fills the line and has some height of its own, for a thumb.
const NOTICE = { textAlign: "center", marginTop: 4 } as const;
const NOTICE_LINK = { display: "block", padding: "4px 0" } as const;

/**
 * Review next on Home: decide each role with one tap. A decided row shrinks to the role's title and
 * its outcome, with Undo, until Home reloads, and the next role joins so the list keeps `size` roles to decide.
 * Home's "To review" number jumps here (`#review-next`): `total` is that number, and the heading links to all of them whenever
 * the list holds fewer roles to decide than it counts, also when a decision kept here no longer matches the stored one.
 */
export function ReviewNext({ rows, size, total, hidden, assistantLabel }: { rows: ReviewRow[]; size: number; total: number; hidden: number; assistantLabel: string }) {
  const [order, setOrder] = useState<string[]>([]);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [reasonFor, setReasonFor] = useState<Decision | null>(null);
  const [focusUndo, setFocusUndo] = useState<string | null>(null);
  // Rows just undone stay visible from their last copy until the refreshed list includes them again.
  const snapshots = useRef(new Map<string, ReviewRow>());
  for (const row of rows) snapshots.current.set(row.id, row);
  const [restored, setRestored] = useState<Set<string>>(() => new Set());

  const byId = new Map(rows.map((row) => [row.id, row]));
  const list: string[] = [];
  let open = 0;
  for (const id of order) {
    if (decisions[id]) list.push(id);
    else if ((byId.has(id) || restored.has(id)) && open < size) { list.push(id); open += 1; }
  }
  for (const row of rows) {
    if (open >= size) break;
    if (!list.includes(row.id) && !decisions[row.id]) { list.push(row.id); open += 1; }
  }

  useEffect(() => {
    const present = new Set(rows.map((row) => row.id));
    setRestored((current) => [...current].some((id) => present.has(id)) ? new Set([...current].filter((id) => !present.has(id))) : current);
  }, [rows]);

  // Opened with #review-next in the address (the To review number in a new tab): show the section, then take the fragment off for the reason SectionLink gives.
  // A frame later, so Next.js has patched replaceState on a fresh page load; before that it would not learn the new address, and Back from a role would keep showing the role.
  useEffect(() => {
    if (window.location.hash !== "#review-next") return;
    document.getElementById("review-next")?.scrollIntoView();
    const frame = window.requestAnimationFrame(() => {
      if (window.location.hash === "#review-next") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!focusUndo) return;
    document.getElementById(`undo-${focusUndo}`)?.focus();
    setFocusUndo(null);
  }, [focusUndo]);

  function setFlag<T>(setter: React.Dispatch<React.SetStateAction<Record<string, T>>>, id: string, value: T | undefined) {
    setter((current) => {
      const next = { ...current };
      if (value === undefined) delete next[id]; else next[id] = value;
      return next;
    });
  }

  async function decide(row: ReviewRow, verdict: Verdict) {
    if (busy[row.id]) return;
    const shown = list;
    setFlag<boolean>(setBusy, row.id, true);
    setFlag<string>(setErrors, row.id, undefined);
    try {
      const form = new FormData();
      form.set("jobId", row.id);
      form.set("verdict", verdict);
      // A tap raises no submit event, so start the wake that lets the action's page update land (DEV-140).
      wakeAfterSubmit();
      const receipt = await addFeedback(form);
      if (!receipt) throw new Error("Already reviewed");
      setOrder(shown);
      setFlag<Decision>(setDecisions, row.id, { row, verdict, receipt, reasons: [] });
      setRestored((current) => { const next = new Set(current); next.delete(row.id); return next; });
      setFocusUndo(row.id);
      // The row shrinks and the ones under it move up; this row stays, and its Undo works at once (see guardTap).
      rowsMoved(`review:${row.id}`);
    } catch {
      setFlag<string>(setErrors, row.id, FAILED);
    } finally {
      setFlag<boolean>(setBusy, row.id, undefined);
    }
  }

  async function undo(decision: Decision) {
    const id = decision.row.id;
    if (busy[id]) return;
    setFlag<boolean>(setBusy, id, true);
    setFlag<string>(setErrors, id, undefined);
    try {
      const form = new FormData();
      form.set("receipt", decision.receipt.token);
      wakeAfterSubmit();
      await undoDecision(form);
      snapshots.current.set(id, decision.row);
      setRestored((current) => new Set(current).add(id));
      setFlag<Decision>(setDecisions, id, undefined);
      rowsMoved();
    } catch {
      setFlag<string>(setErrors, id, FAILED);
    } finally {
      setFlag<boolean>(setBusy, id, undefined);
    }
  }

  const visible = list.map((id) => decisions[id] ?? byId.get(id) ?? snapshots.current.get(id)).filter(Boolean);

  // "All N" leads to the roles the number counts and this list does not show. A role kept here after an undo is not always
  // one of them (the minimum fit may have been raised since), so only the rows the server sent count as shown.
  const counted = list.filter((id) => !decisions[id] && byId.has(id)).length;

  return <section className="section" id="review-next" tabIndex={-1} aria-labelledby="review-next-title">
    <div className="section-head"><h2 id="review-next-title">Review next</h2>{total > counted && <Link href="/pipeline?stage=sourced">All {total}</Link>}</div>
    {visible.length ? <div className="card rv-card"><div className="list rv-list">
      {list.map((id) => {
        const decision = decisions[id];
        const error = errors[id];
        if (decision) {
          const { row, verdict, reasons } = decision;
          const status = `${OUTCOME[verdict]}${reasons.map((reason) => ` · ${REASON_LABELS[reason]}`).join("")}`;
          return <div className="rv" key={id} data-row={`review:${id}`} onClickCapture={guardTap} role="group" aria-label={`${row.title}, ${row.company}`}>
            <div className="rv-done">
              <span className="monogram sm" aria-hidden>{row.initials}</span>
              <span style={{ minWidth: 0 }}>
                <span className="rv-role truncate">{row.title}</span>
                <span className="rv-status truncate" aria-live="polite">{status}{verdict === "relevant" && <> · <Link className="link rv-where" href="/pipeline?stage=to_apply">in Pipeline</Link></>}</span>
              </span>
              <span className="rv-dacts">
                {verdict === "irrelevant" && !decision.explained && <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} aria-label={`Add a reason: ${row.title}`} onClick={() => setReasonFor(decision)}>Add a reason</Button>}
                <Button id={`undo-${id}`} className="btn-ghost btn-sm" type="button" disabled={busy[id]} aria-label={`Undo: ${row.title}`} onClick={() => undo(decision)}>Undo</Button>
              </span>
            </div>
            {error && <p className="error rv-err rv-err-done" role="alert">{error}</p>}
          </div>;
        }
        const row = byId.get(id) ?? snapshots.current.get(id);
        if (!row) return null;
        return <div className="rv" key={id} data-row={`review:${id}`} onClickCapture={guardTap} role="group" aria-label={`${row.title}, ${row.company}`}>
          <div className="rv-open">
            <div className="rv-head">
              <span className="monogram sm" aria-hidden>{row.initials}</span>
              <span style={{ minWidth: 0 }}><span className="title truncate">{row.title}</span><span className="meta truncate">{row.meta}</span>{row.posting && <span className="note warn truncate">{row.posting}</span>}{row.fitScore === null && <span className="note truncate">Not scored yet</span>}</span>
              <span className="cluster" style={{ gap: 6, flexWrap: "nowrap" }}><Score value={row.fitScore} size="sm" /><ChevronRight className="chev" aria-hidden /></span>
              {row.reasons.length > 0 && <span className="rv-why">{row.reasons.map((reason) => <span className={`fx ${reason.direction === "+" ? "plus" : "minus"}`} key={`${reason.direction}${reason.factor}`}>
                <span className="mk">{reason.direction === "+" ? <Check aria-hidden /> : <Minus aria-hidden />}</span>
                <span className="sr-only">{reason.direction === "+" ? "Fits: " : "Concern: "}</span>{reason.factor}
              </span>)}</span>}
              <Link className="hit" href={`/jobs/${row.id}`} aria-label={`Open ${row.title} at ${row.company}`} />
            </div>
            <div className="rv-acts">
              <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} onClick={() => decide(row, "relevant")}>Shortlist</Button>
              <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} onClick={() => decide(row, "maybe")}>Later</Button>
              <Button className="btn-ghost btn-sm" type="button" disabled={busy[id]} onClick={() => decide(row, "irrelevant")}>Pass</Button>
            </div>
            {error && <p className="error rv-err" role="alert">{error}</p>}
          </div>
        </div>;
      })}
    </div></div> : <div className="card empty"><strong>Inbox clear</strong><span className="small">New roles appear here after a search.</span></div>}
    {/* One link over the whole line, so a tap on the number or the words works too. */}
    {hidden > 0 && <p className="faint tiny" style={NOTICE}><Link href="/pipeline?stage=sourced&min=0" style={NOTICE_LINK}>{hidden} low-fit {hidden === 1 ? "role" : "roles"} hidden · <span className="link">show</span></Link></p>}

    <PassReasonSheet
      pass={reasonFor ? { jobId: reasonFor.row.id, feedbackId: reasonFor.receipt.feedbackId ?? "", title: reasonFor.row.title } : null}
      assistantLabel={assistantLabel}
      onClose={() => setReasonFor(null)}
      onSaved={(reasons, noted) => {
        if (!reasonFor) return;
        const id = reasonFor.row.id;
        setDecisions((current) => current[id] ? { ...current, [id]: { ...current[id], reasons, explained: reasons.length > 0 || noted } } : current);
      }}
    />
  </section>;
}
