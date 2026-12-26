import Link from "next/link";
import { Check, ChevronRight, ExternalLink, FileText, Minus, RotateCcw } from "lucide-react";
import { AppBar } from "@/components/app-bar";
import { AskAssistant } from "@/components/ask-assistant";
import { Disclosure } from "@/components/disclosure";
import { JobActions, type JobTailoring } from "@/components/job-actions";
import { Markdown } from "@/components/markdown";
import { QaList } from "@/components/qa-list";
import { Score } from "@/components/score";
import { SubmitButton } from "@/components/submit-button";
import { TaskRefresh } from "@/components/task-refresh";
import { Textarea } from "@/components/ui/input";
import { addNote, bringBackJob } from "@/lib/actions";
import { CV_TAILORING_PURPOSE, roleTailoringState } from "@/lib/cv-tailoring";
import type { getJobDetail } from "@/lib/data";
import { daysAgo, fitBand, formatDate, formatShortDate, formatTime, formatWeekday, humanize, initials, scoreTone, shortSource, workModeLabel } from "@/lib/format";
import { savedForLaterAfterMoves, stageLabel } from "@/lib/job-workflow";
import { DEFAULT_TIME_ZONE } from "@/lib/time";
import { inPostingCheckScope, isPostingMoved, postingDayLabel, postingMoveExplanation, postingNotice } from "@/lib/posting-status";

type Detail = NonNullable<Awaited<ReturnType<typeof getJobDetail>>>;
const steps = ["sourced", "to_apply", "applied", "screening", "interviewing", "offer"] as const;

/** A one-tap decision is stored as "Triage decision: <verdict>"; the role's history says it in the words of the buttons. */
const TRIAGE_NOTES: Record<string, string> = { "Triage decision: relevant": "Shortlisted", "Triage decision: maybe": "Saved for later", "Triage decision: irrelevant": "Passed" };

export function JobView({ data, timeZone }: { data: Detail; timeZone?: string }) {
  const { job, company } = data;
  const factors = [...(job.fitFactors ?? [])];
  const positives = factors.filter((factor) => factor.direction === "+").sort((a, b) => b.weight - a.weight);
  const concerns = factors.filter((factor) => factor.direction === "-").sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  const stepIndex = steps.indexOf(job.status as (typeof steps)[number]);
  const interruptedRequests = new Set(data.interruptedRequestIds);
  const tailoringState = roleTailoringState(data.tailoringRequests, data.tailorings.map((item) => item.tailoring));
  const tailoringRequest = tailoringState.kind === "working" ? data.tailoringRequests.find((request) => request.id === tailoringState.requestId) : undefined;
  const tailoring: JobTailoring = tailoringState.kind === "working"
    ? { ...tailoringState, label: tailoringRequest?.status === "in_progress" && !interruptedRequests.has(tailoringRequest.id) ? "CV tailoring in progress" : data.assistantStatus.tailoringWaitLabel }
    : tailoringState;
  const watchedRequests = [...data.requests, ...data.tailoringRequests];
  const hasActiveRequest = watchedRequests.some((request) => request.status === "open" || request.status === "in_progress");
  const hasRunningRequest = watchedRequests.some((request) => request.status === "in_progress" && !interruptedRequests.has(request.id));
  const latestMove = data.history[0];
  const canUndo = Boolean(latestMove?.fromStatus && latestMove.fromStatus !== "archived" && latestMove.toStatus === job.status);
  const tone = scoreTone(job.fitScore);
  // Through the app, which records the opening so Home can ask "Did you apply?".
  const postingHref = `/jobs/${job.id}/posting`;
  const now = new Date();
  const zone = timeZone ?? DEFAULT_TIME_ZONE;
  const assistant = data.workspace.assistantLabel;
  const moved = isPostingMoved(job);
  const closed = ["rejected", "withdrawn", "archived", "irrelevant"].includes(job.status);
  const moveExplanation = postingMoveExplanation(job, now, zone, assistant);
  const posting = postingNotice(job, now, zone);
  const broughtBack = job.postingBroughtBackAt && inPostingCheckScope(job) ? `Brought back ${postingDayLabel(job.postingBroughtBackAt, now, zone)}. ${assistant} will not move it again.` : null;
  const facts: { k: string; v: string | null; warn?: boolean }[] = [
    { k: "Location", v: job.location },
    { k: "Work mode", v: workModeLabel(job.workMode) },
    { k: "Salary", v: job.salaryText },
    { k: "Posted", v: job.postedAt ? formatDate(job.postedAt) : null },
    { k: "Found", v: `${formatDate(job.discoveredAt)} · ${shortSource(job.source)}` },
    { k: "Posting", v: posting?.text ?? null, warn: posting?.warn },
    { k: "Best CV", v: data.cv?.name ?? null },
  ].filter((fact) => fact.v);
  const savedAfterMove = savedForLaterAfterMoves(data.history, data.activity, Boolean(job.triagedAt));
  const timeline = [
    ...data.history.map((item, index) => ({ id: item.id, date: item.createdAt, text: item.note && Object.hasOwn(TRIAGE_NOTES, item.note) ? TRIAGE_NOTES[item.note] : item.actor === "system" && item.toStatus === "archived" ? `${assistant} moved to Closed${item.note ? ` · ${item.note}` : ""}` : `${item.actor === "assistant" ? "Assistant moved" : "Moved"} to ${stageLabel(item.toStatus, savedAfterMove[index])}${item.note ? ` · ${item.note}` : ""}` })),
    ...data.activity.filter((item) => item.type !== "status_changed" && item.type !== "request_created").map((item) => ({ id: item.id, date: item.createdAt, text: item.type === "note_added" ? String(item.payload?.note ?? item.message) : item.message })),
  ].sort((a, b) => +new Date(b.date) - +new Date(a.date));
  const suggestions = [
    "Which of my CV variants fits this best, and why?",
    `What is ${company.name} like to work for?`,
    "Is the seniority right for me?",
    "What would you put in a short cover letter?",
    "Draft a two-line follow-up message",
  ];

  return <>
    <TaskRefresh active={hasActiveRequest} intervalMs={hasRunningRequest ? 5_000 : 15_000} />
    <AppBar title={company.name} back="/pipeline" actions={<a className="icon-btn" href={postingHref} target="_blank" rel="noreferrer" aria-label="Open original posting"><ExternalLink aria-hidden /></a>} />

    <section className="card card-pad">
      <div className="triage-head">
        <span className="monogram lg night" aria-hidden>{initials(company.name)}</span>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ fontSize: 21, lineHeight: 1.15 }}>{job.title}</h1>
          <div className="muted small" style={{ marginTop: 3 }}>{company.name}{job.location ? ` · ${job.location}` : ""}</div>
        </div>
        <Score value={job.fitScore} size="lg" />
      </div>
      <div className="cluster" style={{ marginTop: 12 }}>
        <span className={`pill ${closed ? "" : job.status === "offer" ? "good" : "brand"}`}>{moved ? "Closed" : stageLabel(job.status, job.triagedAt)}</span>
        {job.fitScore != null && !closed && !moved && <span className={`pill ${tone === "low" ? "" : tone}`}>{fitBand(job.fitScore)}</span>}
        {job.workMode && <span className="pill outline">{workModeLabel(job.workMode)}</span>}
        {company.tier === "a" && <span className="pill night">Priority</span>}
        {job.analysisStatus !== "complete" && <span className="pill warn">{job.analysisStatus === "failed" ? "Analysis failed" : "Analysis pending"}</span>}
      </div>
      {stepIndex >= 0 && <div className="status-steps" style={{ marginTop: 14 }} aria-label={`Stage ${stepIndex + 1} of ${steps.length}`}>{steps.map((step, index) => <i key={step} className={index < stepIndex ? "done" : index === stepIndex ? "current" : ""} />)}</div>}
      {moved ? <div style={{ marginTop: 14 }}>
        <p className="muted small">{moveExplanation}</p>
        <div className="btn-row" style={{ marginTop: 12 }}>
          <form action={bringBackJob}><input type="hidden" name="jobId" value={job.id} /><SubmitButton className="btn-secondary" pendingLabel="Bringing back…"><RotateCcw aria-hidden />Bring back</SubmitButton></form>
          {job.postingMovedReason === "not_seen_open" && <a className="btn btn-ghost" href={postingHref} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />Open posting</a>}
        </div>
        {/* A role's CV stays reachable while it is in Closed, as it is for other closed roles. */}
        {(tailoring.kind === "review" || tailoring.kind === "ready") && <div className="cluster" style={{ marginTop: 10 }}><Link className="btn btn-ghost btn-sm" href={`/cv?tailoring=${tailoring.tailoringId}`}><FileText aria-hidden />{tailoring.kind === "review" ? "Review CV changes" : "CV for this role"}</Link></div>}
      </div> : <div style={{ marginTop: 14 }}>
        {broughtBack && <p className="muted small" style={{ marginBottom: 12 }}>{broughtBack}</p>}
        <JobActions jobId={job.id} title={job.title} company={company.name} status={job.status} untriaged={!job.triagedAt && job.status === "sourced"} canUndo={canUndo} tailoring={tailoring} canTailor={data.hasCv} assistantLabel={data.assistantStatus.assistantLabel} rejection={data.rejection} timeZone={timeZone} />
      </div>}
    </section>

    {(positives.length > 0 || concerns.length > 0) && <section className="section">
      <div className="grid-2">
        {positives.length > 0 && <div className="card card-pad"><div className="overline" style={{ marginBottom: 10 }}>Why it fits</div><ul className="bullets">{positives.map((factor) => <li className="bullet plus" key={factor.factor}><span className="mark"><Check aria-hidden /></span><span><b>{factor.factor}.</b> <span className="why">{factor.note}</span></span></li>)}</ul></div>}
        <div className="card card-pad"><div className="overline" style={{ marginBottom: 10 }}>Watch out</div>{concerns.length > 0 ? <ul className="bullets">{concerns.map((factor) => <li className="bullet minus" key={factor.factor}><span className="mark"><Minus aria-hidden /></span><span><b>{factor.factor}.</b> <span className="why">{factor.note}</span></span></li>)}</ul> : <p className="muted small">No concerns were recorded in this analysis.</p>}</div>
      </div>
    </section>}

    {facts.length > 0 && <section className="section card card-pad"><div className="facts">{facts.map((fact) => <div className="fact" key={fact.k}><div className="k">{fact.k}</div><div className={`v ${fact.warn ? "warn" : ""}`}>{fact.v}</div></div>)}</div></section>}

    <section className="section">
      <div className="section-head"><h2>Ask assistant</h2></div>
      <div className="card card-pad stack" style={{ gap: 12 }}>
        <AskAssistant jobId={job.id} suggestions={suggestions} />
        <QaList requests={data.requests.filter((request) => request.purpose !== CV_TAILORING_PURPOSE)} assistantStatus={data.assistantStatus} interruptedRequestIds={data.interruptedRequestIds} requestWaitReasons={data.requestWaitReasons} />
      </div>
    </section>

    <section className="section">
      <div className="section-head"><h2>Details</h2></div>
      <Disclosure title="Role description" meta={job.descriptionMd ? undefined : "not captured"}><Markdown content={job.descriptionMd} fallback="No description has been captured." /><a className="link small" href={postingHref} target="_blank" rel="noreferrer">Original posting ↗</a></Disclosure>
      <Disclosure title="Full analysis" meta={job.analysisStatus !== "complete" ? humanize(job.analysisStatus) : undefined}><Markdown content={job.fitAnalysisMd} fallback={job.analysisError ?? "Not analysed yet."} /></Disclosure>
      <Disclosure title={`About ${company.name}`}><Markdown content={company.dossierMd} fallback="No company research has been saved yet. Job ingestion does not currently add company research." />{company.website && <a className="link small" href={company.website} target="_blank" rel="noreferrer">Company site ↗</a>}</Disclosure>
    </section>

    {data.interviews.length > 0 && <section className="section">
      <div className="section-head"><h2>Interviews</h2></div>
      <div className="card"><div className="list">{data.interviews.map((interview) => <Link className="row interactive" key={interview.id} href={`/interviews/${interview.id}`}>
        <span className={`pill ${interview.outcome === "passed" ? "good" : interview.outcome === "failed" ? "bad" : interview.outcome === "cancelled" ? "" : "brand"}`}>{humanize(interview.outcome)}</span>
        <span style={{ minWidth: 0 }}><span className="title truncate">{humanize(interview.stage)}</span><span className="meta">{formatWeekday(interview.scheduledAt, interview.timeZone)} · {formatTime(interview.scheduledAt, interview.timeZone)}</span></span>
        <ChevronRight className="chev" aria-hidden />
      </Link>)}</div></div>
    </section>}

    <section className="section">
      <div className="section-head"><h2>Notes</h2></div>
      <form action={addNote} className="card card-pad stack" style={{ gap: 8 }}>
        <input type="hidden" name="jobId" value={job.id} />
        <Textarea name="note" required placeholder="Add a private note" style={{ minHeight: 60 }} aria-label="Note" />
        <div><SubmitButton className="btn-ghost btn-sm" pendingLabel="Saving…">Save note</SubmitButton></div>
      </form>
      {timeline.length > 0 && <Disclosure quiet title="History" meta={`${timeline.length}`}>
        <div className="timeline">{timeline.map((item) => <div className="timeline-item" key={item.id}><span className="timeline-icon"><span className="dot" style={{ width: 6, height: 6 }} /></span><div className="timeline-text">{item.text}</div><div className="timeline-time" title={formatDate(item.date)}>{daysAgo(item.date) || formatShortDate(item.date)}</div></div>)}</div>
      </Disclosure>}
    </section>
  </>;
}
