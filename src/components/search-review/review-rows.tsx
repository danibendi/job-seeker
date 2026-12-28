import Link from "next/link";
import { ChevronRight, CirclePause, ListChecks, LoaderCircle, MessageCircleQuestion, MessageCircleWarning } from "lucide-react";
import { formatRelativeStartTime } from "@/lib/assistant-status";
import type { SearchReviewView } from "@/lib/search-review-store";

type RowContent = { icon: React.ReactNode; tone: string; spin?: boolean; title: string; meta: string };

/** The one-line summary of an open review, shared by Settings and Home. */
export function reviewRowContent(view: SearchReviewView, assistantLabel: string, timeZone: string, context: "settings" | "home"): RowContent | null {
  const started = view.taskStartedAt ? `Started ${formatRelativeStartTime(view.taskStartedAt, new Date(), timeZone)} · usually under 2 minutes` : "Usually under 2 minutes";
  switch (view.display) {
    case "preparing_questions": return { icon: <LoaderCircle aria-hidden />, tone: "st-brand", spin: true, title: `${assistantLabel} is preparing questions`, meta: started };
    case "drafting": return { icon: <LoaderCircle aria-hidden />, tone: "st-brand", spin: true, title: `${assistantLabel} is drafting changes`, meta: started };
    case "questions": return { icon: <MessageCircleQuestion aria-hidden />, tone: "", title: "Questions about your search", meta: `${view.questions.length} to answer` };
    case "proposal": return { icon: <ListChecks aria-hidden />, tone: "", title: "Changes to your search", meta: `${view.changes.length} to decide` };
    case "failed": return { icon: <MessageCircleWarning aria-hidden />, tone: "st-bad", title: `${assistantLabel} could not finish`, meta: context === "home" ? `Search review · ${(view.failureReason ?? "stopped").toLowerCase()}` : view.failureReason ?? "Stopped" };
    case "paused": return { icon: <CirclePause aria-hidden />, tone: "st-warn", title: `${assistantLabel} is paused`, meta: view.pauseReason ?? "Needs attention" };
    case "interrupted": return { icon: <CirclePause aria-hidden />, tone: "st-warn", title: `${assistantLabel} stopped responding`, meta: context === "home" ? "Search review · waiting for it to come back" : "Waiting for it to come back" };
    default: return null;
  }
}

export function ReviewLinkRow({ view, assistantLabel, timeZone, context }: { view: SearchReviewView; assistantLabel: string; timeZone: string; context: "settings" | "home" }) {
  const content = reviewRowContent(view, assistantLabel, timeZone, context);
  if (!content) return null;
  return <Link className={context === "home" ? "row interactive" : "rv-row"} href={`/search-review/${view.id}`}>
    <span className={`menu-icon ${content.tone} ${content.spin ? "spin" : ""}`}>{content.icon}</span>
    <span style={{ minWidth: 0 }} aria-live="polite"><span className="title truncate">{content.title}</span><span className="meta truncate">{content.meta}</span></span>
    <ChevronRight className="chev" aria-hidden />
  </Link>;
}

/** A status card on the review page: icon, title and meta, with an optional body. */
export function ReviewMessage({ icon, tone, spin, title, meta, children }: { icon: React.ReactNode; tone: string; spin?: boolean; title: string; meta?: string; children?: React.ReactNode }) {
  return <section className="card msg" aria-live="polite">
    <div className="row plain-icon">
      <span className={`menu-icon ${tone} ${spin ? "spin" : ""}`}>{icon}</span>
      <span style={{ minWidth: 0 }}><span className="title">{title}</span>{meta && <span className="meta">{meta}</span>}</span>
    </div>
    {children && <div className="msg-body">{children}</div>}
  </section>;
}
