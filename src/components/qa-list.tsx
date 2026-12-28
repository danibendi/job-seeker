import { AnswerFocus } from "@/components/answer-focus";
import { Disclosure } from "@/components/disclosure";
import { Markdown } from "@/components/markdown";
import { answerEntryId } from "@/lib/answer-link";
import { roleQuestionStatusLabel, type AssistantStatus } from "@/lib/assistant-status";
import { formatShortDate } from "@/lib/format";
import { cancelledByOwner } from "@/lib/owner-cancel";

type Request = { id: string; text: string; status: "open" | "in_progress" | "answered" | "failed" | "dismissed"; responseMd: string | null; errorMd: string | null; createdAt: Date; answeredAt: Date | null };

export function QaList({
  requests,
  limit = 6,
  assistantStatus,
  interruptedRequestIds = [],
  requestWaitReasons,
}: {
  requests: Request[];
  limit?: number;
  assistantStatus?: AssistantStatus;
  interruptedRequestIds?: readonly string[];
  requestWaitReasons?: Readonly<Record<string, string>>;
}) {
  // Mounted even with no questions, so an answer link to one that is gone still loses its parameter.
  if (!requests.length) return <AnswerFocus />;
  const interrupted = new Set(interruptedRequestIds);
  // Older questions are on the page but hidden, so an answer's notification can still show the one it names.
  return <div className="qa">{requests.map((request, index) => {
    const statusText = assistantStatus
      ? roleQuestionStatusLabel(request, assistantStatus, interrupted, requestWaitReasons)
      : cancelledByOwner(request)
        ? "Cancelled by you"
      : request.status === "failed"
        ? `Failed · ${request.errorMd ?? "no details"}`
        : request.status === "dismissed"
          ? "Dismissed"
          : request.status === "in_progress" && !interrupted.has(request.id)
            ? "An agent is working on it"
            : "Waiting for an agent";
    return <div className="qa-item" key={request.id} id={answerEntryId(request.id)} hidden={index >= limit}>
      {request.status === "answered" && request.responseMd
        ? <Disclosure quiet title={<span className="qa-q">{request.text}</span>} meta={formatShortDate(request.answeredAt ?? request.createdAt)}><Markdown className="compact" content={request.responseMd} /></Disclosure>
        : <><div className="qa-q">{request.text}</div><div className="qa-status">{statusText}</div></>}
    </div>;
  })}<AnswerFocus /></div>;
}
