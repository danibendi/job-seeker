import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, CalendarClock, ChevronRight, FileText, LogIn, MessageCircleWarning, SlidersHorizontal } from "lucide-react";
import { AssistantStatusRow } from "@/components/assistant-status-row";
import { FoldedRows } from "@/components/folded-rows";
import { NeedsYou } from "@/components/needs-you";
import { RefreshWhenStale } from "@/components/refresh-when-stale";
import { MovedToClosed } from "@/components/moved-to-closed";
import { ReviewNext, type ReviewRow } from "@/components/review-next";
import { SectionLink } from "@/components/section-link";
import { SubmitButton } from "@/components/submit-button";
import { TaskRefresh } from "@/components/task-refresh";
import { getSearchSettings, getTodayData } from "@/lib/data";
import { homeAssistantStatus } from "@/lib/assistant-status";
import { getHomeLinkedinPhase } from "@/lib/linkedin-connection";
import { completeFollowUp, dismissRequest, dismissTailoring, retryRequest } from "@/lib/actions";
import { CV_TAILORING_PURPOSE } from "@/lib/cv-tailoring";
import { formatTime, formatWeekday, humanize, initials, workModeLabel } from "@/lib/format";
import { reviewReasons } from "@/lib/review";
import { zonedDateParts } from "@/lib/time";
import { postingRowWarning } from "@/lib/posting-status";
import { redirect } from "next/navigation";
import { hasDatabase } from "@/db";
import { ReviewLinkRow } from "@/components/search-review/review-rows";
import { getActiveSearchReview, getSearchReviewView } from "@/lib/search-review-store";

export const metadata: Metadata = { title: "Home" };
export const dynamic = "force-dynamic";

const REVIEW_ROWS = 5;
/** Follow-ups shown before the rest fold behind one row. One row more is shown rather than folded on its own. */
const FOLLOW_UPS_SHOWN = 3;

export default async function HomePage() {
  const [data, phase, settings] = await Promise.all([getTodayData(), getHomeLinkedinPhase(), getSearchSettings()]);
  if (!data.workspace.onboardingCompletedAt) redirect("/onboarding");
  const linkedinSignIn = phase === "signed_out";
  const headline = homeAssistantStatus(data.assistantStatus, phase);
  const activeReview = hasDatabase() ? await getActiveSearchReview() : null;
  const searchReview = activeReview ? await getSearchReviewView(activeReview.id) : null;
  // Questions and a proposal wait here; while the assistant works, the status row names the review.
  const reviewNeedsYou = searchReview && ["questions", "proposal", "failed", "paused", "interrupted"].includes(searchReview.display) ? searchReview : null;
  const reviewWaiting = Boolean(searchReview && ["preparing_questions", "drafting"].includes(searchReview.display));
  const now = new Date();
  const { hour } = zonedDateParts(now, data.timeZone);
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const longDate = new Intl.DateTimeFormat("en-GB", { timeZone: data.timeZone, weekday: "long", day: "numeric", month: "long" }).format(now);
  const otherNeeds = (reviewNeedsYou ? 1 : 0) + data.tailorings.length + data.followUps.length + data.failedRequests.length + (data.recentFailure ? 1 : 0) + (linkedinSignIn ? 1 : 0);
  // Every role still to review goes to the client list, so the next role can join as soon as one is decided.
  const review: ReviewRow[] = data.jobs.map(({ job, company }) => ({
    id: job.id,
    title: job.title,
    company: company.name,
    initials: initials(company.name),
    meta: `${company.name}${job.location ? ` · ${job.location}` : ""}${job.workMode ? ` · ${workModeLabel(job.workMode)}` : ""}${company.tier === "a" ? " · Priority" : ""}`,
    fitScore: job.fitScore,
    reasons: reviewReasons(job.fitFactors),
    posting: postingRowWarning(job, now, data.timeZone),
  }));

  const busy = headline.status.state === "working" || data.pendingRequests > 0 || reviewWaiting;
  // Follow-ups can run to ten rows, which pushed Review next far down a phone: the first few show, the rest wait behind one row.
  const followUps = data.followUps.map(({ job, company }) => <div className="row" key={job.id}>
    <span className="menu-icon"><CalendarClock aria-hidden /></span>
    <Link href={`/jobs/${job.id}`} style={{ minWidth: 0 }}><span className="title truncate">Follow up with {company.name}</span><span className="meta truncate">{job.title}</span></Link>
    <form action={completeFollowUp}><input type="hidden" name="jobId" value={job.id} /><SubmitButton className="btn-ghost btn-sm" pendingLabel="…">Done</SubmitButton></form>
  </div>);

  return <>
    <RefreshWhenStale renderedAt={now.getTime()} />
    <TaskRefresh active={busy || headline.status.state !== "none"} intervalMs={busy ? 15_000 : 60_000} />
    <header className="page-head">
      <div><div className="overline">{longDate}</div><h1>{greeting}, {data.workspace.ownerName}</h1></div>
      <Link href="/settings" className="icon-btn raised" aria-label="Settings"><SlidersHorizontal aria-hidden /></Link>
    </header>

    <section className="hero" aria-label="This week">
      <div className="overline">This week</div>
      <div className="hero-stats">
        {/* Roles waiting for a decision, at or above the search's minimum fit. When that hides some, the label says so ("fit ≥ 70"), as Pipeline's filter does.
            The number jumps to Review next below, which decides them with one tap and links to all of them when it shows fewer. */}
        <SectionLink className="hero-stat" section="review-next"><span className={`value ${data.stats.review ? "brand" : ""}`}>{data.stats.review}</span><span className="label">To review{data.stats.hidden > 0 && <small>fit ≥ {settings.minimumFitScore}</small>}</span></SectionLink>
        {/* This week's applications against the weekly goal. */}
        <Link className="hero-stat" href="/insights"><span className="value">{data.stats.applications}{data.stats.target ? <small>/{data.stats.target}</small> : null}</span><span className="label">Applied</span></Link>
        {/* Roles in screening, interviews or at an offer. */}
        <Link className="hero-stat" href="/pipeline?stage=interviewing"><span className="value">{data.stats.interviewing}</span><span className="label">In talks</span></Link>
      </div>
      <MovedToClosed counts={data.stats.movedToClosed} />
    </section>

    <AssistantStatusRow {...headline} variant="home" />

    <NeedsYou prompts={data.applyPrompts.map(({ job, company, openedAt }) => ({ jobId: job.id, title: job.title, company: company.name, openedAt: openedAt.toISOString() }))} otherCount={otherNeeds}>
      {reviewNeedsYou && <ReviewLinkRow view={reviewNeedsYou} assistantLabel={data.workspace.assistantLabel} timeZone={data.timeZone} context="home" />}
      {data.tailorings.map(({ tailoring, job, company }) => <div className="row" key={tailoring.id}>
        <span className="menu-icon"><FileText aria-hidden /></span>
        <Link href={`/cv?tailoring=${tailoring.id}`} style={{ minWidth: 0 }}><span className="title truncate">CV changes for {company.name}</span><span className="meta truncate">{tailoring.changes.filter((change) => change.decision === "pending").length} to decide · {job.title}</span></Link>
        <form action={dismissTailoring}><input type="hidden" name="tailoringId" value={tailoring.id} /><SubmitButton className="btn-ghost btn-sm" pendingLabel="…">Dismiss</SubmitButton></form>
      </div>)}
      {followUps.length > FOLLOW_UPS_SHOWN + 1
        ? <>{followUps.slice(0, FOLLOW_UPS_SHOWN)}<FoldedRows label={`Show all ${followUps.length} follow-ups`}>{followUps.slice(FOLLOW_UPS_SHOWN)}</FoldedRows></>
        : followUps}
      {data.failedRequests.map((request) => <div className="row" key={request.id} style={{ alignItems: "flex-start" }}>
        <span className="menu-icon" style={{ background: "var(--bad-soft)", color: "var(--bad-ink)" }}><MessageCircleWarning aria-hidden /></span>
        <span style={{ minWidth: 0 }}>
          {request.purpose === CV_TAILORING_PURPOSE
            ? (() => {
              const text = <><span className="title truncate">{data.workspace.assistantLabel} could not prepare CV changes</span><span className="meta truncate">{[request.jobTitle, request.company].filter(Boolean).join(" · ") || "The role was removed"}</span></>;
              return request.jobId ? <Link href={`/jobs/${request.jobId}`} style={{ display: "block", minWidth: 0 }}>{text}</Link> : text;
            })()
            : <><span className="title truncate">{data.workspace.assistantLabel} could not answer</span><span className="meta truncate">{request.text}</span></>}
          <span className="cluster" style={{ gap: 4, marginTop: 8 }}>
            <form action={retryRequest}><input type="hidden" name="requestId" value={request.id} /><SubmitButton className="btn-ghost btn-sm" pendingLabel="…">Retry</SubmitButton></form>
            <form action={dismissRequest}><input type="hidden" name="requestId" value={request.id} /><SubmitButton className="btn-ghost btn-sm" pendingLabel="…">Dismiss</SubmitButton></form>
          </span>
        </span>
      </div>)}
      {linkedinSignIn && <Link className="row interactive" href="/settings?tab=search#linkedin">
        <span className="menu-icon" style={{ background: "var(--warn-soft)", color: "var(--warn-ink)" }}><LogIn aria-hidden /></span>
        <span style={{ minWidth: 0 }}><span className="title truncate">Sign in to LinkedIn again</span><span className="meta truncate">Searches skip LinkedIn until you do</span></span>
        <ChevronRight className="chev" aria-hidden />
      </Link>}
      {data.recentFailure && <Link className="row interactive" href="/operator?tab=log">
        <span className="menu-icon" style={{ background: "var(--warn-soft)", color: "var(--warn-ink)" }}><AlertTriangle aria-hidden /></span>
        <span style={{ minWidth: 0 }}><span className="title truncate">{humanize(data.recentFailure.workflow)} failed</span><span className="meta">See what happened</span></span>
        <ChevronRight className="chev" aria-hidden />
      </Link>}
    </NeedsYou>

    <ReviewNext rows={review} size={REVIEW_ROWS} total={data.stats.review} hidden={data.stats.hidden} assistantLabel={data.workspace.assistantLabel} />

    {data.interviews.length > 0 && <section className="section">
      <div className="section-head"><h2>Coming up</h2><Link href="/interviews">All</Link></div>
      <div className="card"><div className="list">{data.interviews.map(({ interview, job, company }) => <Link className="row interactive" key={interview.id} href={`/interviews/${interview.id}`}>
        <span className="monogram sm" aria-hidden>{initials(company.name)}</span>
        <span style={{ minWidth: 0 }}><span className="title truncate">{company.name} · {humanize(interview.stage)}</span><span className="meta truncate">{formatWeekday(interview.scheduledAt, interview.timeZone)} · {formatTime(interview.scheduledAt, interview.timeZone)} · {job.title}</span></span>
        <ChevronRight className="chev" aria-hidden />
      </Link>)}</div></div>
    </section>}
  </>;
}
