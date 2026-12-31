import Link from "next/link";
import { AlertTriangle, Clock3, ListChecks } from "lucide-react";
import { SaveForm } from "@/components/save-form";
import { Markdown } from "@/components/markdown";
import { PlaceText } from "@/components/place-text";
import { Select } from "@/components/ui/input";
import { controlAgentTask, resumeWorker } from "@/lib/actions";
import { isSupersededAgentTaskCheckpoint } from "@/lib/agent-task-contract";
import { isPartialSearchResult, type AgentTaskRecord, type AgentWorkerPauseRecord } from "@/lib/agent-tasks";
import { isInterruptedTask } from "@/lib/assistant-status";
import { assignableExecutors, selectableExecutors, supportedExecutor, type WorkerExecutor } from "@/lib/executor-options";
import { formatShortDate, formatTime, humanize } from "@/lib/format";
import { sourcelessSearchMessage } from "@/lib/linkedin-connection-state";
import { linkedinContinuesLater } from "@/lib/linkedin-continuation";
import { dailyCoverageName, firstPassCoverageName, linkedinReadLabel, linkedinReadingLine, linkedinSkippedNote, type LinkedinReadingSummary } from "@/lib/linkedin-search-labels";
import { ownerCancelNote } from "@/lib/owner-cancel";
import { webSearchSkipLabel, type WebSearchGapReason, type WebSearchSkip } from "@/lib/web-search-report";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function nonnegativeInteger(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function trackCoverage(label: string, value: unknown) {
  const track = record(value);
  if (!track) return null;
  const lanes = Array.isArray(track.lanes) ? track.lanes.map(record).filter((lane) => lane !== null) : [];
  const touched = lanes.filter((lane) => lane.touched_in_run === true).length;
  const untouched = lanes.length - touched;
  const pending = nonnegativeInteger(track.pending_detail_count);
  const backlog = nonnegativeInteger(track.backlog_pending_detail_count);
  return `${label}: ${touched}/${lanes.length} lanes touched · ${untouched} untouched · ${pending} details pending${backlog ? ` · ${backlog} earlier pending` : ""}`;
}

function coverageSummary(task: AgentTaskRecord) {
  const coverage = record(task.result?.linkedin_coverage);
  if (!coverage || coverage.complete !== false) return [];
  // An early look this task took for new roles is part of what it read, and of what it left.
  if (coverage.phase === "bootstrap_30d") return [trackCoverage(firstPassCoverageName(coverage.backfill), coverage.backfill), trackCoverage("New roles", coverage.fresh)].filter((line): line is string => Boolean(line));
  if (coverage.phase === "daily_1d") return [trackCoverage(dailyCoverageName(coverage.fresh), coverage.fresh)].filter((line): line is string => Boolean(line));
  return [trackCoverage("Fresh", coverage.fresh), trackCoverage("Backfill", coverage.backfill)].filter((line): line is string => Boolean(line));
}

const WEB_GAP_NAMES: Record<WebSearchGapReason, string> = {
  time_limit: "time limit reached", search_limit: "search or page limit reached", vacancy_limit: "vacancy limit reached", posting_limit: "posting limit reached",
  blocked: "some were blocked", unconfirmed: "some could not be confirmed", unreported: "none could be confirmed", stopped_early: "the assistant stopped early",
};

/** What a search's planned web searches came to, for the operator; empty when it had none. */
function webSearchLines(task: AgentTaskRecord): string[] {
  const coverage = record(task.result?.web_search_coverage);
  if (!coverage) return [];
  if (typeof coverage.skipped_reason === "string") return [`Web search skipped: ${webSearchSkipLabel(coverage.skipped_reason as WebSearchSkip).toLowerCase()}.`];
  const reason = typeof coverage.reason === "string" ? WEB_GAP_NAMES[coverage.reason as WebSearchGapReason] : null;
  const live = nonnegativeInteger(coverage.live_searches);
  const lines = [`Web searches: ${nonnegativeInteger(coverage.checked)}/${nonnegativeInteger(coverage.planned)} checked · ${live} live ${live === 1 ? "search" : "searches"} seen${reason ? ` · ${reason}` : ""}`];
  if (coverage.reason === "unreported") {
    const version = record(task.result?.worker_run)?.codex_cli_version;
    lines.push(`Codex${typeof version === "string" ? ` ${version}` : ""} did not report any live web search, so none could be confirmed. Check that the worker supports this Codex version (docs/agents.md) before reading this as a bad search.`);
  }
  return lines;
}

function taskTitle(kind: string) {
  return kind === "search" ? "Job search" : kind === "linkedin_evaluate" ? "LinkedIn evaluation" : kind === "cv_tailor" ? "CV tailoring" : kind === "search_review" ? "Search review" : kind === "linkedin_signin" ? "LinkedIn sign-in" : "Question";
}

function hasIncompleteLinkedinCoverage(task: AgentTaskRecord) {
  return record(task.result?.linkedin_coverage)?.complete === false;
}

function executorName(executor: string) {
  return executor === "unassigned" ? "No executor chosen" : executor === "api" ? "API worker" : executor === "codex" ? "Codex" : "Hermes";
}

/** Executor name before the word "worker": "Codex", "Hermes", "API". */
function workerName(executor: string) {
  return executorName(executor).replace(/ worker$/, "");
}

function evaluationsPending(pending: number) {
  return `${pending} ${pending === 1 ? "evaluation" : "evaluations"} pending`;
}

const PAUSE_REASONS: Record<string, string> = {
  usage_limit: "Subscription usage limit reached",
  login_required: "Sign-in missing or expired",
};

function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Bounded run facts recorded by trusted worker code, never model output. */
function workerRunSummary(task: AgentTaskRecord) {
  const run = record(task.result?.worker_run) ?? record(task.checkpoint.worker_run);
  if (!run) return null;
  const usage = record(run.usage) ?? {};
  const tokens = count(usage.input_tokens) + count(usage.output_tokens);
  const parts = [
    typeof run.codex_cli_version === "string" ? `${executorName(String(run.executor ?? task.executor))} ${run.codex_cli_version}` : executorName(String(run.executor ?? task.executor)),
    typeof run.model === "string" ? run.model : null,
    typeof run.reasoning_effort === "string" ? `${run.reasoning_effort} effort` : null,
    typeof run.elapsed_seconds === "number" ? `${Math.round(run.elapsed_seconds)} s` : null,
    tokens ? `${tokens.toLocaleString("en-GB")} tokens` : null,
    typeof run.failure_category === "string" ? `stopped: ${humanize(run.failure_category)}` : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

export function WorkerPauses({ pauses, timeZone, heldExecutors = [], registeredExecutors }: { pauses: AgentWorkerPauseRecord[]; timeZone: string; heldExecutors?: string[]; registeredExecutors?: string[] }) {
  if (!pauses.length) return null;
  return <>{pauses.map((pause) => <article className="card card-pad stack" key={pause.workerId} style={{ gap: 8 }}>
    <div className="between"><div style={{ minWidth: 0 }}><strong>{executorName(pause.executor)} worker</strong><div className="tiny muted truncate">{pause.workerId}</div></div><span className="pill warn">Paused</span></div>
    <ul className="bullets">
      <li className="bullet minus"><span className="mark"><AlertTriangle aria-hidden /></span><span>{PAUSE_REASONS[pause.reason] ?? humanize(pause.reason)} · {formatShortDate(pause.pausedAt, timeZone)} {formatTime(pause.pausedAt, timeZone)}</span></li>
      <li className="bullet neutral"><span className="mark"><Clock3 aria-hidden /></span><span>{heldExecutors.includes(pause.executor) ? "Queued tasks wait" : registeredExecutors && !registeredExecutors.includes(pause.executor) ? `No ${executorName(pause.executor)} worker is registered` : `Other ${executorName(pause.executor)} workers keep working`}</span></li>
      {pause.taskId && <li className="bullet neutral"><span className="mark"><ListChecks aria-hidden /></span><a className="link" href={`#task-${pause.taskId}`}>Held task</a></li>}
    </ul>
    <div><SaveForm action={resumeWorker} label="Resume worker" pendingLabel="Resuming…" buttonClass="btn-secondary btn-sm" buttonAriaLabel={`Resume worker ${pause.workerId}`}><input type="hidden" name="workerId" value={pause.workerId} /></SaveForm></div>
  </article>)}</>;
}

const EXECUTOR_SHORT: Record<WorkerExecutor, string> = { codex: "Codex", hermes: "Hermes", api: "Direct API" };

export function AgentTaskList({ tasks, timeZone, workerPauses = [], heldExecutors = [], offlineSiblingExecutors = [], registeredExecutors, dismissedRequestIds = [], closedReviewTaskIds = [], interruptedTaskIds, linkedinReadings = {}, seenTaskIds = [], evaluatedRoles = {} }: { tasks: AgentTaskRecord[]; timeZone: string; workerPauses?: AgentWorkerPauseRecord[]; heldExecutors?: string[]; offlineSiblingExecutors?: string[]; registeredExecutors?: string[]; dismissedRequestIds?: readonly string[]; closedReviewTaskIds?: readonly string[]; interruptedTaskIds?: readonly string[]; seenTaskIds?: readonly string[]; linkedinReadings?: Record<string, LinkedinReadingSummary[]>; evaluatedRoles?: Readonly<Record<string, string>> }) {
  const dismissed = new Set(dismissedRequestIds);
  const closedReviews = new Set(closedReviewTaskIds);
  const offered = selectableExecutors();
  const interruptedIds = interruptedTaskIds ? new Set(interruptedTaskIds) : null;
  // Group evaluation children once; the list can hold the whole owner-action backlog.
  const evaluationsByParent = new Map<string, AgentTaskRecord[]>();
  for (const child of tasks) {
    if (child.kind !== "linkedin_evaluate" || !child.parentTaskId) continue;
    evaluationsByParent.set(child.parentTaskId, [...(evaluationsByParent.get(child.parentTaskId) ?? []), child]);
  }
  return <div className="stack"><WorkerPauses pauses={workerPauses} timeZone={timeZone} heldExecutors={heldExecutors} registeredExecutors={registeredExecutors} />{tasks.length === 0 && <div className="card card-pad">No tasks yet. Use “Search now” in Activity or ask a question.</div>}{tasks.map((task) => {
    const active = ["queued", "running", "waiting_for_user"].includes(task.status);
    // Only executors that can run this task: a search review runs on Codex only, the direct API runs only a public-only search.
    const choices = assignableExecutors(task, offered);
    const interrupted = interruptedIds ? interruptedIds.has(task.id) : isInterruptedTask(task);
    const replacedByTailoring = task.checkpoint?.supersededBy === "cv_tailor";
    const superseded = isSupersededAgentTaskCheckpoint(task.checkpoint, task.id) || replacedByTailoring;
    const requestDismissed = task.requestId !== null && dismissed.has(task.requestId);
    // A search review that was dismissed or has moved on: the server refuses to retry its task.
    const reviewClosed = closedReviews.has(task.id);
    const message = typeof task.checkpoint.message === "string" ? task.checkpoint.message : null;
    const summary = typeof task.result?.summary === "string" ? task.result.summary : null;
    const children = evaluationsByParent.get(task.id) ?? [];
    const continuing = linkedinContinuesLater(task.result);
    const readLabel = linkedinReadLabel(task.result, timeZone);
    // One line per finished reading of this task, from the readings' own record.
    const readings = task.kind === "search" ? linkedinReadings[task.id] ?? [] : [];
    const readingLines = readings.map((reading) => ({ attempt: reading.attempt, line: linkedinReadingLine(reading, readings.length > 1) }));
    // Not repeated when the error line below is the same reason (a search cancelled for having no other source).
    const skipped = task.payload.linkedinSkipped;
    const skippedNote = task.kind === "search" ? linkedinSkippedNote({ status: task.status, linkedinSkipped: skipped, linkedinSkippedDetail: task.payload.linkedinSkippedDetail }, timeZone) : null;
    const cancelledForIt = ((skipped === "signed_out" || skipped === "not_connected") && task.lastError === sourcelessSearchMessage(skipped))
      || (skippedNote !== null && task.lastError === skippedNote);
    const skippedLabel = cancelledForIt ? null : skippedNote;
    const partial = task.kind === "search" && task.status === "succeeded" && isPartialSearchResult(task.result);
    const coverage = coverageSummary(task);
    const webLines = task.kind === "search" ? webSearchLines(task) : [];
    const runSummary = workerRunSummary(task);
    // The person's own choice is not a failure (DEV-263).
    const ownerCancel = ownerCancelNote(task);
    const pillTone = task.status === "failed" ? "bad" : interrupted || partial ? "warn" : task.status === "succeeded" ? "good" : "outline";
    const pillLabel = interrupted ? "Interrupted" : partial ? "Partial" : humanize(task.status);
    return <article className="card card-pad stack" id={`task-${task.id}`} key={task.id} style={{ gap: 10 }}>
      <div className="between"><strong>{taskTitle(task.kind)}</strong><span className={`pill ${pillTone}`}>{pillLabel}</span></div>
      <div className="small muted">{executorName(task.executor)} · {formatShortDate(task.createdAt, timeZone)} {formatTime(task.createdAt, timeZone)} · Attempt {task.attemptCount}/{task.maxAttempts}</div>
      {task.snapshotId && evaluatedRoles[task.snapshotId] && <p className="small">{evaluatedRoles[task.snapshotId]}</p>}
      {readLabel && <p className="small">{readLabel}{continuing && " Continuing from the saved position in the next task."}</p>}
      {readingLines.map(({ attempt, line }) => <p className="small" key={attempt}>{line}</p>)}
      {skippedLabel && <p className="small"><PlaceText text={skippedLabel} /></p>}
      {interrupted && <p className="small">{task.attemptCount >= task.maxAttempts ? `The ${workerName(task.executor)} worker stopped during this task on its final attempt.` : `The ${workerName(task.executor)} worker stopped during this task. It runs again when the worker is back.`}</p>}
      {task.status === "queued" && <p className="small">{task.executor === "unassigned" ? (choices.length ? "Choose an executor below to let its worker pick this up." : task.kind === "search_review" ? "A search review runs on Codex, which this installation does not offer." : "No assistant this installation offers can run this task.") : heldExecutors.includes(task.executor) ? (offlineSiblingExecutors.includes(task.executor) ? `Waiting until the paused ${workerName(task.executor)} worker is resumed or another ${workerName(task.executor)} worker comes back online.` : `Waiting until the paused ${workerName(task.executor)} worker is resumed.`) : seenTaskIds.includes(task.id) ? `The ${workerName(task.executor)} worker is connected but has not taken this task.` : `Waiting for the ${workerName(task.executor)} worker.`}</p>}
      {task.status === "waiting_for_user" && <p className="small">Needs your attention. Resolve the issue, then retry.</p>}
      {requestDismissed && <p className="small muted">Request dismissed</p>}
      {replacedByTailoring && <p className="small muted">Replaced by CV tailoring; retry the request from the role or Home.</p>}
      {message && <p className="small">{message}</p>}
      {ownerCancel ? <p className="small muted">{ownerCancel}</p> : task.lastError && <p className="error small"><PlaceText text={task.lastError} /></p>}
      {children.length > 0 && <div className="small">{evaluationsPending(children.filter((child) => ["queued", "running", "waiting_for_user"].includes(child.status)).length)} · {children.filter((child) => child.status === "succeeded").length} complete · {children.filter((child) => ["failed", "cancelled"].includes(child.status)).length} failed or cancelled</div>}
      {partial && <div className="notice warn small"><strong>{hasIncompleteLinkedinCoverage(task) ? "LinkedIn coverage is incomplete." : "Search coverage is incomplete."}</strong>{[...coverage, ...webLines].map((line) => <div key={line}>{line}</div>)}</div>}
      {!partial && webLines.map((line) => <p className="small" key={line}>{line}</p>)}
      {summary && <Markdown className="reader small" content={summary} />}
      {task.parentTaskId && <Link className="small link" href={`/operator#task-${task.parentTaskId}`}>Parent search</Link>}
      <details><summary className="small muted">Run details</summary><div className="small muted" style={{ overflowWrap: "anywhere" }}>Task {task.id}{task.claimedBy && <><br />Worker {task.claimedBy}</>}{task.leaseExpiresAt && task.status === "running" && !interrupted && <><br />Lease until {formatTime(task.leaseExpiresAt, timeZone)}</>}{task.externalRef && <><br />External run {task.externalRef}</>}{runSummary && <><br />{runSummary}</>}</div></details>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "start" }}>
        {task.status === "queued" && choices.length === 1 && task.executor !== choices[0] && <SaveForm action={controlAgentTask} label={`Assign to ${EXECUTOR_SHORT[choices[0]]}`} pendingLabel="Assigning…" buttonClass="btn-ghost btn-sm"><input type="hidden" name="taskId" value={task.id} /><input type="hidden" name="operation" value="assign" /><input type="hidden" name="executor" value={choices[0]} /></SaveForm>}
        {task.status === "queued" && choices.length > 1 && <SaveForm action={controlAgentTask} label="Assign" pendingLabel="Assigning…" buttonClass="btn-ghost btn-sm"><input type="hidden" name="taskId" value={task.id} /><input type="hidden" name="operation" value="assign" /><label className="sr-only" htmlFor={`executor-${task.id}`}>Executor</label><Select className="field-sm" name="executor" id={`executor-${task.id}`} defaultValue={supportedExecutor(task.executor, choices) === "unassigned" ? choices[0] : supportedExecutor(task.executor, choices)}>{choices.map((executor) => <option value={executor} key={executor}>{EXECUTOR_SHORT[executor]}</option>)}</Select></SaveForm>}
        {active && <SaveForm action={controlAgentTask} label="Cancel" pendingLabel="Cancelling…" buttonClass="btn-ghost btn-sm"><input type="hidden" name="taskId" value={task.id} /><input type="hidden" name="operation" value="cancel" /></SaveForm>}
        {["failed", "waiting_for_user", "cancelled"].includes(task.status) && !superseded && !requestDismissed && !reviewClosed && task.kind !== "linkedin_signin" && <SaveForm action={controlAgentTask} label="Retry" pendingLabel="Queuing…" buttonClass="btn-ghost btn-sm"><input type="hidden" name="taskId" value={task.id} /><input type="hidden" name="operation" value="retry" /></SaveForm>}
      </div>
    </article>;
  })}</div>;
}
