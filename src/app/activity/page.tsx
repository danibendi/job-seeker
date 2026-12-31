import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, ArrowRight, Ban, Bot, CircleCheck, Clock3, FileText, LoaderCircle, MessageCircle, Search, Settings2, ThumbsUp } from "lucide-react";
import { AssistantStatusRow } from "@/components/assistant-status-row";
import { TaskRefresh } from "@/components/task-refresh";
import { AskAssistant } from "@/components/ask-assistant";
import { Disclosure } from "@/components/disclosure";
import { EmptyState } from "@/components/empty-state";
import { HashScroll } from "@/components/hash-scroll";
import { Markdown } from "@/components/markdown";
import { ResumeAssistant } from "@/components/resume-assistant";
import { PlaceText } from "@/components/place-text";
import { SearchNowAppBar } from "@/components/search-now";
import { SubmitButton } from "@/components/submit-button";
import { WebSearchReportBody } from "@/components/web-search-report";
import { retryRequest } from "@/lib/actions";
import { requestResponse } from "@/lib/agent-tasks";
import { getActivityData } from "@/lib/data";
import { formatShortDate, formatTime, humanize, roleName } from "@/lib/format";
import { plainStageNames } from "@/lib/job-workflow";
import { linkedinReadLabel, linkedinSkippedNote } from "@/lib/linkedin-search-labels";
import { cancelledByOwner } from "@/lib/owner-cancel";
import { SEARCH_LIST_MAX, SEARCH_PAGE_SIZE, formatSearchWhen, missedWhen, ownerSearchInProgress, searchListLength, searchOutcome, usualSearchMinutes, type SearchOutcomeKind } from "@/lib/search-history";
import type { WebSearchReport } from "@/lib/web-search-report";

export const metadata: Metadata = { title: "Agent activity" };
export const dynamic = "force-dynamic";
// Search now runs the posting re-check after responding, inside this limit.
export const maxDuration = 60;

const TABS = [
  { id: "timeline", label: "Timeline" },
  { id: "searches", label: "Searches" },
  { id: "requests", label: "Requests" },
] as const;

function iconFor(type: string, actor: string) {
  if (/fail|error|warning|conflict|unavailable/.test(type)) return { Icon: AlertTriangle, tone: "warn" };
  if (/discovered|search/.test(type)) return { Icon: Search, tone: "brand" };
  if (/status/.test(type)) return { Icon: ArrowRight, tone: "" };
  if (/feedback/.test(type)) return { Icon: ThumbsUp, tone: "good" };
  if (/request/.test(type)) return { Icon: MessageCircle, tone: "brand" };
  if (/cv|tailoring/.test(type)) return { Icon: FileText, tone: "" };
  if (/settings|notification/.test(type)) return { Icon: Settings2, tone: "" };
  return { Icon: actor === "assistant" ? Bot : ThumbsUp, tone: "" };
}

/** What the web searches of a search that ended with a plan for them covered. */
function webReport(search: { status: string; webSearch: WebSearchReport | null }) {
  return ["succeeded", "failed", "cancelled"].includes(search.status) && search.webSearch && !search.webSearch.skipped ? search.webSearch : null;
}

const OUTCOME_ICONS: Record<SearchOutcomeKind, typeof Clock3> = {
  done: CircleCheck,
  checking: LoaderCircle,
  running: LoaderCircle,
  partly: AlertTriangle,
  skipped: AlertTriangle,
  failed: AlertTriangle,
  cancelled: Ban,
  waiting: Clock3,
  hold: Clock3,
};

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ tab?: string; show?: string }> }) {
  const params = await searchParams;
  const tab = TABS.some((option) => option.id === params.tab) ? params.tab! : "timeline";
  const searchLimit = searchListLength(params.show);
  const data = await getActivityData(searchLimit);
  const { timeZone, assistantStatus } = data;
  const now = new Date();
  const interruptedRequests = new Set(data.interruptedRequestIds);
  const usualMinutes = usualSearchMinutes(data.searches);
  const searches = data.searches.map((search) => ({ ...search, outcome: searchOutcome(search, search.evaluations, search.waitReason, now, usualMinutes, search.webSearch) }));
  // The last search to end first: an older report says which of its gaps the searches after it checked.
  const reported = searches.filter(webReport).sort((left, right) => (right.completedAt?.getTime() ?? 0) - (left.completedAt?.getTime() ?? 0));
  const reportsAfter = (id: string) => reported.slice(0, reported.findIndex((search) => search.id === id)).flatMap((search) => webReport(search) ?? []);
  // Refresh quickly only while work moves. Pending role checks with no worker to
  // take them do not move.
  const moving = data.workMoving;
  // A pause or offline flip changes only when someone acts, so it refreshes
  // slowly.
  const waitingOnOwner = assistantStatus.state === "paused" || assistantStatus.state === "offline";
  const hasAssistant = assistantStatus.state !== "none";
  // A LinkedIn reading the app planned itself never hides Search now.
  const searchQueued = data.requests.some(({ request }) => ownerSearchInProgress(request));
  // Running means a worker has it now: not paused with the assistant, and not left behind by a worker that stopped.
  const searchRunning = !waitingOnOwner && data.requests.some(({ request }) => ownerSearchInProgress(request) && request.status === "in_progress" && !interruptedRequests.has(request.id));
  const requestLabel = (request: { id: string; status: string; errorMd: string | null }) => {
    if (cancelledByOwner(request)) return "Cancelled by you";
    if (request.status === "answered" || request.status === "failed" || request.status === "dismissed") return humanize(request.status);
    if (request.status === "in_progress" && !interruptedRequests.has(request.id)) return "In progress";
    const reason = data.requestWaitReasons[request.id] ?? assistantStatus.waitReason;
    return reason ? `Waiting · ${reason}` : "Waiting";
  };
  const dayOf = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long" }).format(date);
  const grouped = new Map<string, typeof data.events>();
  for (const event of data.events) { const key = dayOf(event.entry.createdAt); grouped.set(key, [...(grouped.get(key) ?? []), event]); }

  return <>
    <HashScroll />
    <TaskRefresh active={moving || waitingOnOwner || hasAssistant} intervalMs={moving ? 5_000 : waitingOnOwner ? 30_000 : 60_000} />
    <SearchNowAppBar title="Agent activity" back="/more" queued={searchQueued} running={searchRunning} />
    <AssistantStatusRow status={assistantStatus} variant="activity" action={assistantStatus.resumable ? <ResumeAssistant assistantLabel={assistantStatus.assistantLabel} /> : undefined} />
    <nav className="scroller" aria-label="View" style={{ marginBottom: 10 }}>{TABS.map((option) => <Link key={option.id} aria-current={tab === option.id ? "page" : undefined} className={`seg ${tab === option.id ? "active" : ""}`} href={`/activity?tab=${option.id}`}>{option.label}</Link>)}</nav>

    {tab === "timeline" && (grouped.size ? <div className="card card-pad">{[...grouped.entries()].map(([day, events]) => <div key={day}>
      <div className="overline timeline-day">{day}</div>
      <div className="timeline">{events.map(({ entry, job, company }) => { const { Icon, tone } = iconFor(entry.type, entry.actor); return <div className="timeline-item" key={entry.id}>
        <span className={`timeline-icon ${tone}`}><Icon aria-hidden /></span>
        <div><div className="timeline-text">{plainStageNames(entry.message)}{job && <> <Link href={`/jobs/${job.id}`}>{roleName(job.title, company?.name)}</Link></>}</div><div className="timeline-sub">{entry.actor === "assistant" ? "Assistant" : entry.actor === "system" ? "System" : "You"} · {humanize(entry.type)}</div></div>
        <div className="timeline-time">{formatTime(entry.createdAt, timeZone)}</div>
      </div>; })}</div>
    </div>)}</div> : <EmptyState title="Nothing logged yet" />)}

    {tab === "searches" && (searches.length ? <>
      <div className="card"><div className="list search-list">{searches.map((search, index) => {
        const Icon = OUTCOME_ICONS[search.outcome.kind];
        const spin = search.outcome.kind === "running" || search.outcome.kind === "checking";
        // What the search read on LinkedIn, or why it left LinkedIn out, in the app's own words.
        const linkedinNotes = [linkedinReadLabel(search.result, timeZone), linkedinSkippedNote(search, timeZone)].filter((note): note is string => Boolean(note));
        // A search with nothing to search for has no answer beyond the reason in its row.
        const answer = search.status === "succeeded" && search.outcome.kind !== "skipped" && search.result ? requestResponse(search.result) : null;
        const web = webReport(search);
        return <div className={`run-row srow${web ? " with-report" : answer || search.failure ? " with-answer" : ""}`} key={search.id} id={index === searchLimit - SEARCH_PAGE_SIZE && index > 0 ? "more-searches" : undefined}>
          <span className={`timeline-icon ${search.outcome.tone === "neutral" ? "" : search.outcome.tone}${spin ? " spin" : ""}`}><Icon aria-hidden /></span>
          <div style={{ minWidth: 0 }}><span className="title">{["queued", "running", "waiting_for_user", "cancelled"].includes(search.status) ? <Link className="link row-link" href={`/operator#task-${search.id}`}>{formatSearchWhen(search.createdAt, now, timeZone)}</Link> : formatSearchWhen(search.createdAt, now, timeZone)}</span><span className="meta outcome">{search.outcome.label}</span>{search.outcome.notes.map((note) => <span className="meta" key={note}>{note}</span>)}{linkedinNotes.map((note) => <span className="meta" key={note}><PlaceText text={note} /></span>)}
            {search.failure && <p className="error tiny"><PlaceText text={search.failure} /></p>}
            {web && <Disclosure quiet reveal title={<span className="small">Web search</span>}><WebSearchReportBody report={web} missedWhen={missedWhen(web.previousRunAt, search.startedAt ?? search.createdAt, now, timeZone)} assistantLabel={assistantStatus.assistantLabel} later={reportsAfter(search.id)} /></Disclosure>}
            {answer && <Disclosure quiet reveal title={<span className="small">Answer</span>}><Markdown className="reader" content={answer} /></Disclosure>}
          </div>
        </div>;
      })}</div></div>
      {/* A plain link: a full page load, unaffected by client navigation that a refresh can cancel (DEV-140). It lands on the first new row. */}
      {data.hasMoreSearches && searchLimit < SEARCH_LIST_MAX && <a className="btn btn-secondary btn-block show-more" href={`/activity?tab=searches&show=${searchLimit + SEARCH_PAGE_SIZE}#more-searches`}>Show more</a>}
    </> : <EmptyState title="No searches yet" />)}

    {tab === "requests" && <>
      <div className="card card-pad" style={{ marginBottom: 12 }}>
        <AskAssistant suggestions={["What did you find this week?", "Which roles should I prioritise today?", "Which agencies should I contact first?"]} placeholder="Ask about the search" />
      </div>
      {data.requests.length ? <div className="card"><div className="list">{data.requests.map(({ request, job }) => <div className="row plain" key={request.id} style={{ alignItems: "start" }}>
        <div style={{ minWidth: 0 }}>
          <div className="title">{data.requestTaskIds[request.id] ? <Link className="link row-link" href={`/operator#task-${data.requestTaskIds[request.id]}`}>{request.text}</Link> : request.text}</div>
          <div className="meta">{formatShortDate(request.createdAt, timeZone)} · {requestLabel(request)}{request.purpose === "search_now" && " · Search"}{job && <> · <Link className="link" href={`/jobs/${job.id}`}>{job.title}</Link></>}</div>
          {request.status === "answered" && request.responseMd && <Disclosure quiet title={<span className="small">Answer</span>}><Markdown className="reader" content={request.responseMd} /></Disclosure>}
          {request.status === "failed" && !cancelledByOwner(request) && request.errorMd && <p className="error tiny"><PlaceText text={request.errorMd} /></p>}
        </div>
        {request.status === "failed" && <form action={retryRequest}><input type="hidden" name="requestId" value={request.id} /><SubmitButton className="btn-ghost btn-sm" pendingLabel="…">Retry</SubmitButton></form>}
      </div>)}</div></div> : <EmptyState title="No requests yet" />}
    </>}
  </>;
}
