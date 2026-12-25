import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleCheck, CirclePause, LoaderCircle, MessageCircleWarning, RotateCcw, TriangleAlert, Undo2 } from "lucide-react";
import { AppBar } from "@/components/app-bar";
import { SearchNow } from "@/components/search-now";
import { TaskRefresh } from "@/components/task-refresh";
import { ProposalForm } from "@/components/search-review/proposal-form";
import { QuestionsForm } from "@/components/search-review/questions-form";
import { ReviewButtonForm } from "@/components/search-review/review-form";
import { ReviewMessage } from "@/components/search-review/review-rows";
import { StartReviewForm } from "@/components/search-review/start-review-form";
import { dismissSearchReview, retrySearchReview, undoSearchReview } from "@/lib/actions";
import { formatRelativeStartTime } from "@/lib/assistant-status";
import { getAppTimeZone, isAssistantResumable, isSearchQueued } from "@/lib/data";
import { appliedLabel } from "@/lib/search-review";
import { getSearchReviewView } from "@/lib/search-review-store";
import { getWorkspace } from "@/lib/workspace";
import { hasDatabase } from "@/db";

export const metadata: Metadata = { title: "Search review" };
export const dynamic = "force-dynamic";

export default async function SearchReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const view = hasDatabase() ? await getSearchReviewView(id) : null;
  if (!view) notFound();
  // A paused assistant is resumed on Activity only while its status row offers Resume (a usage limit); otherwise in Operator.
  const [workspace, timeZone, searchQueued, resumeInActivity] = await Promise.all([getWorkspace(), getAppTimeZone(), view.display === "applied" ? isSearchQueued() : Promise.resolve(false), view.display === "paused" && view.pausedAtUsageLimit ? isAssistantResumable() : Promise.resolve(false)]);
  const label = workspace.assistantLabel.trim() || "Assistant";
  const started = view.taskStartedAt ? `Started ${formatRelativeStartTime(view.taskStartedAt, new Date(), timeZone)} · usually under 2 minutes` : "Usually under 2 minutes";
  const answersKept = view.phase === "proposal" ? "Your answers are kept." : null;
  const waiting = ["preparing_questions", "drafting", "paused", "interrupted"].includes(view.display);
  const working = view.display === "preparing_questions" || view.display === "drafting";

  return <>
    <AppBar title="Search review" back="/settings?tab=search" />
    <TaskRefresh active={waiting} intervalMs={working ? 5_000 : 30_000} />
    <div className="review-page">
      {view.display === "preparing_questions" && <ReviewMessage icon={<LoaderCircle aria-hidden />} tone="st-brand" spin title={`${label} is preparing questions`} meta={started}>
        <p className="small muted">You can leave this page. You’ll also find the questions on Home under Needs you.</p>
      </ReviewMessage>}

      {view.display === "questions" && <QuestionsForm reviewId={view.id} questions={view.questions} assistantLabel={label} />}

      {view.display === "drafting" && <ReviewMessage icon={<LoaderCircle aria-hidden />} tone="st-brand" spin title={`${label} is drafting changes`} meta={started}>
        <p className="small muted">You can leave this page. You’ll also find the changes on Home under Needs you.</p>
      </ReviewMessage>}

      {view.display === "proposal" && <ProposalForm reviewId={view.id} changes={view.changes} />}

      {view.display === "applied" && <ReviewMessage icon={<CircleCheck aria-hidden />} tone="st-good" title={appliedLabel(view.appliedCount)} meta={view.undoAvailable ? undefined : "Your settings changed since, so Undo is no longer available."}>
        <div className="cluster">
          <SearchNow queued={searchQueued} />
          {view.undoAvailable && <ReviewButtonForm action={undoSearchReview} reviewId={view.id} pendingLabel="Undoing…"><Undo2 aria-hidden />Undo</ReviewButtonForm>}
        </div>
      </ReviewMessage>}

      {view.display === "stale" && <ReviewMessage icon={<TriangleAlert aria-hidden />} tone="st-warn" title="Nothing was applied" meta={`Your search settings changed after ${label} made this proposal.`}>
        <div className="cluster"><StartReviewForm withNote={false} label="Start a new review" className="btn-secondary btn-sm" /></div>
      </ReviewMessage>}

      {view.display === "failed" && <ReviewMessage icon={<MessageCircleWarning aria-hidden />} tone="st-bad" title={`${label} could not finish the review`} meta={view.failureReason ?? undefined}>
        {answersKept && <p className="small muted">{answersKept}</p>}
        <div className="cluster" style={{ marginTop: answersKept ? 10 : 0 }}>
          <ReviewButtonForm action={retrySearchReview} reviewId={view.id} className="btn-secondary btn-sm" pendingLabel="Retrying…"><RotateCcw aria-hidden />Retry</ReviewButtonForm>
          <ReviewButtonForm action={dismissSearchReview} reviewId={view.id}>Dismiss review</ReviewButtonForm>
        </div>
      </ReviewMessage>}

      {view.display === "paused" && <ReviewMessage icon={<CirclePause aria-hidden />} tone="st-warn" title={`${label} is paused`} meta={view.pauseReason ?? undefined}>
        <p className="small muted">{resumeInActivity ? `Resume ${label} in Activity. The review then carries on by itself.` : `When ${label} is back, resume it in Operator, then retry here.`}{answersKept ? ` ${answersKept}` : ""}</p>
        <div className="cluster" style={{ marginTop: 10 }}>
          {resumeInActivity ? <Link className="btn btn-secondary btn-sm" href="/activity">Open Activity</Link> : <Link className="btn btn-secondary btn-sm" href="/operator">Open Operator</Link>}
          <ReviewButtonForm action={dismissSearchReview} reviewId={view.id}>Dismiss review</ReviewButtonForm>
        </div>
      </ReviewMessage>}

      {view.display === "interrupted" && <ReviewMessage icon={<CirclePause aria-hidden />} tone="st-warn" title={`${label} stopped responding`} meta="The review waits until it is back.">
        {answersKept && <p className="small muted">{answersKept}</p>}
        <div className="cluster" style={{ marginTop: answersKept ? 10 : 0 }}>
          <ReviewButtonForm action={dismissSearchReview} reviewId={view.id}>Dismiss review</ReviewButtonForm>
        </div>
      </ReviewMessage>}

      {view.display === "no_changes" && <ReviewMessage icon={<CircleCheck aria-hidden />} tone="st-good" title="No changes needed" meta="Your search already fits your answers." />}

      {view.display === "undone" && <ReviewMessage icon={<Undo2 aria-hidden />} tone="st-neutral" title="Changes undone" meta="Your earlier search settings are back.">
        <Link className="link small" href="/settings?tab=search">Open search settings</Link>
      </ReviewMessage>}

      {view.display === "dismissed" && <ReviewMessage icon={<CircleCheck aria-hidden />} tone="st-neutral" title="Review dismissed" meta="Your search settings were not changed.">
        <Link className="link small" href="/settings?tab=search">Open search settings</Link>
      </ReviewMessage>}
    </div>
  </>;
}
