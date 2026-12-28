import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Clock3, LoaderCircle } from "lucide-react";
import { AgentTaskList } from "@/components/agent-task-list";
import { AppBar } from "@/components/app-bar";
import { Markdown } from "@/components/markdown";
import { ExecutionForm } from "@/components/settings/execution-form";
import { HashScroll } from "@/components/hash-scroll";
import { TaskRefresh } from "@/components/task-refresh";
import { getAgentExecutionSettings } from "@/lib/agent-tasks";
import { getOperatorData, getSettingsData } from "@/lib/data";
import { formatDate, formatTime, humanize } from "@/lib/format";

export const metadata: Metadata = { title: "Operator" };
export const dynamic = "force-dynamic";

const TABS = [
  { id: "tasks", label: "Tasks" },
  { id: "setup", label: "Setup" },
  { id: "log", label: "Run log" },
] as const;
type Tab = (typeof TABS)[number]["id"];

function RunIcon({ status }: { status: string }) {
  const tone = status === "failed" ? "bad" : status === "succeeded" ? "good" : status === "running" ? "brand" : "";
  const Icon = status === "failed" ? AlertTriangle : status === "succeeded" ? CheckCircle2 : status === "running" ? LoaderCircle : Clock3;
  return <span className={`timeline-icon ${tone}`}><Icon aria-hidden /></span>;
}

/**
 * The operator's controls: the task list with worker details and pauses,
 * who runs the work and its limits, and runs reported by an outside assistant.
 */
export default async function OperatorPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const requested = (await searchParams).tab;
  const data = await getOperatorData();
  // Run log holds automation runs reported from outside; with none there is no tab.
  const tabs = TABS.filter((option) => option.id !== "log" || data.runs.length > 0);
  const tab: Tab = tabs.some((option) => option.id === requested) ? requested as Tab : "tasks";
  const [execution, settingsData] = tab === "setup" ? await Promise.all([getAgentExecutionSettings(), getSettingsData()]) : [null, null];
  const { timeZone } = data;

  // Work held behind paused workers changes only when the owner acts here or
  // elsewhere, so it refreshes slowly.
  const held = new Set<string>(data.heldExecutors);
  const registered = new Set<string>(data.registeredExecutors);
  const interruptedTasks = new Set(data.interruptedTaskIds);
  const moving = data.tasks.some((task) =>
    (task.status === "running" && !interruptedTasks.has(task.id))
    || (task.status === "queued" && task.executor !== "unassigned" && registered.has(task.executor) && !held.has(task.executor)
      && data.assistantStatus.state !== "offline"),
  );
  const heldWork = data.tasks.some((task) => task.status === "queued" && held.has(task.executor));
  const ownerAction = interruptedTasks.size > 0
    || data.workerPauses.length > 0
    || data.tasks.some((task) => task.status === "waiting_for_user")
    || data.assistantStatus.state === "offline";
  const hasAssistant = data.assistantStatus.state !== "none";
  // Run log follows a run still reported as running and always picks up new runs, which arrive from outside
  // whether or not an assistant is connected. Setup is a form, so it never refreshes.
  const runRunning = data.runs.some((run) => run.status === "running");

  return <>
    {tab === "tasks" && <TaskRefresh active={moving || heldWork || ownerAction || hasAssistant} intervalMs={moving ? 5_000 : (heldWork || ownerAction) ? 30_000 : 60_000} />}
    {tab === "log" && <TaskRefresh active intervalMs={runRunning || moving ? 5_000 : 60_000} />}
    <HashScroll />
    <AppBar title="Operator" back="/more" />
    {/* Views replace each other in the history, so Back leaves Operator for the page the person came from (DEV-264). */}
    <nav className="scroller" aria-label="View" style={{ marginBottom: 10 }}>{tabs.map((option) => <Link key={option.id} replace aria-current={tab === option.id ? "page" : undefined} className={`seg ${tab === option.id ? "active" : ""}`} href={option.id === "tasks" ? "/operator" : `/operator?tab=${option.id}`}>{option.label}</Link>)}</nav>

    {tab === "tasks" && <AgentTaskList tasks={data.tasks} timeZone={timeZone} workerPauses={data.workerPauses} heldExecutors={data.heldExecutors} offlineSiblingExecutors={data.offlineSiblingExecutors} registeredExecutors={data.registeredExecutors} dismissedRequestIds={data.dismissedRequestIds} closedReviewTaskIds={data.closedReviewTaskIds} interruptedTaskIds={data.interruptedTaskIds} linkedinReadings={data.linkedinReadings} seenTaskIds={data.seenTaskIds} evaluatedRoles={data.evaluatedRoles} />}

    {tab === "setup" && execution && settingsData && <ExecutionForm settings={execution} maxJobs={settingsData.settings.schedule.maxJobs} />}

    {tab === "log" && <div className="stack" style={{ gap: 8 }}>{data.runs.map((run) => {
      const counts = run.jobsFound || run.jobsAnalyzed ? `${run.jobsFound} found · ${run.jobsAnalyzed} scored` : null;
      const summary = run.summaryMd || run.errorMd;
      const head = <div className="run-row">
        <RunIcon status={run.status} />
        <span style={{ minWidth: 0 }}>
          <span className="title truncate" style={{ display: "block", fontWeight: 650, fontSize: 14 }}>{humanize(run.workflow)}{counts && <span className="faint" style={{ fontWeight: 500 }}> · {counts}</span>}</span>
          <span className="meta" style={{ display: "block", color: "var(--ink-3)", fontSize: 12 }}>{formatDate(run.startedAt)} {formatTime(run.startedAt, timeZone)} · {humanize(run.status)}</span>
        </span>
        {run.status === "failed" ? <span className="pill bad">Failed</span> : run.status === "running" ? <span className="pill brand">Running</span> : null}
      </div>;
      return summary
        ? <details className="card" key={run.id} style={{ overflow: "hidden" }}><summary style={{ listStyle: "none", cursor: "pointer" }}>{head}</summary><div className="run-summary">{run.errorMd && <p className="error" style={{ marginTop: 0, marginBottom: run.summaryMd ? 10 : 0 }}>{run.errorMd}</p>}{run.summaryMd && <Markdown className="reader" content={run.summaryMd} />}</div></details>
        : <div className="card" key={run.id}>{head}</div>;
    })}</div>}
  </>;
}
