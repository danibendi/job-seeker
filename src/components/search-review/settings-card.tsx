import { CircleCheck, Undo2 } from "lucide-react";
import { TaskRefresh } from "@/components/task-refresh";
import { undoSearchReview } from "@/lib/actions";
import { formatRelativePastTime } from "@/lib/assistant-status";
import { appliedLabel } from "@/lib/search-review";
import type { SearchReviewView } from "@/lib/search-review-store";
import { ReviewButtonForm } from "./review-form";
import { ReviewLinkRow } from "./review-rows";
import { StartReviewForm } from "./start-review-form";

const FLASH: Record<string, string> = { undone: "Changes undone", dismissed: "Review dismissed" };

export function SearchReviewCard({ active, lastApplied, assistantLabel, timeZone, flash }: {
  active: SearchReviewView | null;
  lastApplied: SearchReviewView | null;
  assistantLabel: string;
  timeZone: string;
  flash?: string;
}) {
  const waiting = active && ["preparing_questions", "drafting", "paused", "interrupted"].includes(active.display);
  const appliedAt = lastApplied?.appliedAt ? formatRelativePastTime(lastApplied.appliedAt, new Date(), timeZone) : "";
  return <section className="card card-pad settings-card review-card" aria-label="Review my search">
    {waiting && <TaskRefresh active intervalMs={10_000} />}
    <h2>Review my search</h2>
    {lastApplied && <div className="rv-row">
      <span className="menu-icon st-good"><CircleCheck aria-hidden /></span>
      <span style={{ minWidth: 0 }}><span className="title">{appliedLabel(lastApplied.appliedCount)}</span>{appliedAt && <span className="meta">{appliedAt.charAt(0).toUpperCase() + appliedAt.slice(1)}</span>}</span>
      <ReviewButtonForm action={undoSearchReview} reviewId={lastApplied.id} pendingLabel="Undoing…"><Undo2 aria-hidden />Undo</ReviewButtonForm>
    </div>}
    {active ? <ReviewLinkRow view={active} assistantLabel={assistantLabel} timeZone={timeZone} context="settings" /> : <>
      <p className="small muted">{assistantLabel} asks a few questions, then suggests changes for you to accept.</p>
      <StartReviewForm flash={flash && Object.hasOwn(FLASH, flash) ? FLASH[flash] : undefined} />
    </>}
  </section>;
}
