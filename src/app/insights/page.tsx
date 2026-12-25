import type { Metadata } from "next";
import Link from "next/link";
import { AppBar } from "@/components/app-bar";
import { EmptyState } from "@/components/empty-state";
import { getInsightsData } from "@/lib/data-extra";
import { formatShortDate, humanize } from "@/lib/format";
import { JOB_STATUS_LABELS } from "@/lib/job-workflow";
import { hasWeeklyProgress } from "@/lib/weekly-progress";

export const metadata: Metadata = { title: "Insights" };
export const dynamic = "force-dynamic";

export default async function InsightsPage() {
  const data = await getInsightsData();
  const funnelOrder = ["to_apply", "applied", "screening", "interviewing", "offer"] as const;
  const funnel = funnelOrder.map((status) => ({ status, count: data.funnel.find((item) => item.status === status)?.count ?? 0 }));
  const weeks = hasWeeklyProgress(data.weeks) ? data.weeks : [];
  const maxWeek = Math.max(1, ...weeks.map((row) => Math.max(row.target ?? 0, row.actual)));
  const maxReason = Math.max(1, ...data.reasons.map((item) => item.count));
  const period = <span className="faint tiny">last {data.weekCount} weeks</span>;
  return <>
    <AppBar title="Insights" back="/more" />
    {!weeks.length && !data.funnel.length && !data.reasons.length && !data.rejectionReasons.length ? <EmptyState title="Nothing to show yet" /> : <>
      <div className="overline" style={{ marginBottom: 8 }}>In each stage now</div>
      <div className="stat-grid funnel">{funnel.map((item) => <div className="stat" key={item.status}><div className="value">{item.count}</div><div className="label">{JOB_STATUS_LABELS[item.status]}</div></div>)}</div>

      {weeks.length > 0 && <section className="section card card-pad">
        <div className="between" style={{ marginBottom: 10 }}><h2 style={{ fontSize: 16 }}>Applications per week</h2>{/* The word links to where the weekly goal is set; the padding gives a thumb something to hit. */}<span className="faint tiny" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>actual / <Link className="link" href="/settings" aria-label="Change the weekly target" style={{ display: "inline-block", padding: "10px 8px 10px 4px", margin: "-10px -8px -10px -2px", fontSize: "inherit" }}>target</Link></span></div>
        <div className="stack" style={{ gap: 8 }}>{weeks.map((row) => <div key={row.weekStart} style={{ display: "grid", gridTemplateColumns: "56px minmax(0,1fr) 44px", gap: 10, alignItems: "center" }}>
          <span className="small muted num">{formatShortDate(row.weekStart, "UTC")}</span>
          <span className="bar" style={{ position: "relative", height: 8 }}><i className={row.target !== null && row.actual >= row.target ? "good" : ""} style={{ width: `${(row.actual / maxWeek) * 100}%` }} />{row.target !== null && <i style={{ position: "absolute", top: -3, bottom: -3, left: `calc(${(row.target / maxWeek) * 100}% - 1px)`, width: 2, background: "var(--ink)", borderRadius: 1, height: "auto" }} />}</span>
          <span className="small num" style={{ textAlign: "right", fontWeight: 700 }}>{row.actual}{row.target !== null && <span className="faint" style={{ fontWeight: 500 }}>/{row.target}</span>}</span>
        </div>)}</div>
      </section>}

      {data.reasons.length > 0 && <section className="section card card-pad">
        <div className="between" style={{ marginBottom: 10 }}><h2 style={{ fontSize: 16 }}>Why you pass on roles</h2>{period}</div>
        <div className="stack" style={{ gap: 8 }}>{data.reasons.map((item) => <div key={item.reason} style={{ display: "grid", gridTemplateColumns: "120px minmax(0,1fr) 28px", gap: 10, alignItems: "center" }}><span className="small">{humanize(item.reason)}</span><span className="bar"><i style={{ width: `${(item.count / maxReason) * 100}%` }} /></span><span className="small num" style={{ textAlign: "right", fontWeight: 700 }}>{item.count}</span></div>)}</div>
      </section>}

      {data.rejectionReasons.length > 0 && <section className="section card card-pad">
        <div className="between" style={{ marginBottom: 10 }}><h2 style={{ fontSize: 16 }}>Rejection reasons</h2>{period}</div>
        <div className="stack" style={{ gap: 6 }}>{data.rejectionReasons.map((item) => <div className="between" key={item.reason ?? "none"}><span className="small">{item.reason ? humanize(item.reason) : "No reason given"}</span><span className="pill">{item.count}</span></div>)}</div>
      </section>}
    </>}
  </>;
}
