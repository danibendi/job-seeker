import type { Metadata } from "next";
import Link from "next/link";
import { ChevronRight, CirclePause, ExternalLink, TriangleAlert } from "lucide-react";
import { AppBar } from "@/components/app-bar";
import { AddSource, SourceEditor } from "@/components/directory";
import { Disclosure } from "@/components/disclosure";
import { EmptyState } from "@/components/empty-state";
import { Markdown } from "@/components/markdown";
import { watchlistRowId } from "@/components/reveal-row";
import { WatchlistRows } from "@/components/watchlist-rows";
import { hasDatabase } from "@/db";
import { getAgentExecutionSettings } from "@/lib/agent-tasks";
import { getAppTimeZone, getSearchSettings } from "@/lib/data";
import { getWatchlistData } from "@/lib/data-extra";
import { safeHttpUrl } from "@/lib/safe-url";
import { getWatchlistChecksBySite, isWatchlistSearchActive, WATCHLIST_SOURCE } from "@/lib/watchlist-checks";
import { isLinkedInUrl } from "@/lib/watchlist-sources";
import { PlaceText } from "@/components/place-text";
import { WATCHLIST_SWITCH_LOCATION, watchlistRowView, type WatchlistRowView } from "@/lib/watchlist-status";
import { getWorkspace } from "@/lib/workspace";

export const metadata: Metadata = { title: "Watchlist" };
export const dynamic = "force-dynamic";

const KINDS = [
  { id: "company", label: "Companies" },
  { id: "board", label: "Job boards" },
  { id: "alert", label: "Alerts" },
] as const;

function Meta({ cadence, view }: { cadence: string; view: WatchlistRowView }) {
  const text = view.kind === "legacy" ? view.meta : view.meta.text;
  const warn = view.kind === "report" && view.meta.warn;
  return <span className="cluster" style={{ gap: 6 }}>
    <span className="pill outline">{cadence}</span>
    <span className={`faint tiny ck-res${warn ? " warn" : ""}`}>{warn && <TriangleAlert aria-hidden />}{text}</span>
  </span>;
}

function Report({ view }: { view: Extract<WatchlistRowView, { kind: "report" }> }) {
  return <div className="ck">
    {view.headline.warn
      ? <p className="ck-prob"><span>{view.headline.text}</span></p>
      : <div className="ck-new">
        <p className="ck-h">{view.headline.text}</p>
        {view.saved.length > 0 && <div className="ck-saved">
          <span className="ck-k">{view.saved.length} saved</span>
          <div className="ck-links">{view.saved.map((role) => <Link key={role.roleId} className="ck-role" href={`/jobs/${role.jobId}`}><span className="ck-rt">{role.title}<ChevronRight className="ck-chev" aria-hidden /></span></Link>)}</div>
        </div>}
        {view.notFit && <p className="ck-rest">{view.notFit}</p>}
        {view.pending && <p className="ck-rest">{view.pending}</p>}
      </div>}
    {view.headline.warn && view.pending && <p className="ck-rest">{view.pending}</p>}
    {view.noteMd && <Markdown className="compact ck-note" content={view.noteMd} />}
    <div className="ck-ctx">
      <p>{view.when}</p>
      {view.coverage && <p>{view.coverage}</p>}
    </div>
  </div>;
}

export default async function WatchlistPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const [rows, requested] = await Promise.all([getWatchlistData(), searchParams.then((params) => params.kind)]);
  const [checks, execution, settings, timeZone, workspace, searching] = hasDatabase()
    ? await Promise.all([getWatchlistChecksBySite(), getAgentExecutionSettings(), getSearchSettings(), getAppTimeZone(), getWorkspace(), isWatchlistSearchActive()])
    : [null, null, null, null, null, false];
  const enabled = Boolean(execution?.searchSources.includes(WATCHLIST_SOURCE));
  const now = new Date();
  const kind = KINDS.some((option) => option.id === requested) ? requested as (typeof KINDS)[number]["id"] : KINDS.find((option) => rows.some((row) => row.kind === option.id))?.id ?? "company";
  // Checked sites first, as before; a check by a search or through owner MCP both count.
  const checkedOnce = (row: (typeof rows)[number]) => row.lastCheckedAt || checks?.checks.get(row.id)?.latest ? 1 : 0;
  const visible = rows.filter((row) => row.kind === kind).sort((a, b) => checkedOnce(b) - checkedOnce(a) || a.label.localeCompare(b.label));
  return <>
    <AppBar title="Watchlist" back="/more" actions={<AddSource kind={kind} />} />
    <nav className="scroller" aria-label="Kind" style={{ marginBottom: 10 }}>{KINDS.map((option) => { const count = rows.filter((row) => row.kind === option.id).length; return <Link key={option.id} aria-current={kind === option.id ? "page" : undefined} className={`seg ${kind === option.id ? "active" : ""}`} href={`/watchlist?kind=${option.id}`}>{option.label}<span className="count">{count}</span></Link>; })}</nav>
    {!enabled && rows.length > 0 && <p className="wl-off"><CirclePause aria-hidden /><span>Searches skip these sites while “Watchlist sites” is off in <PlaceText text={WATCHLIST_SWITCH_LOCATION} />.</span></p>}
    {visible.length ? <WatchlistRows>{visible.map((item) => {
      const url = safeHttpUrl(item.url);
      const site = checks?.checks.get(item.id);
      const view = watchlistRowView({
        cadence: item.cadence,
        url: item.url,
        latest: site?.latest ?? null,
        latestGood: site?.latestGood ?? null,
        previousGood: site?.previousGood ?? null,
        goodChecks: site?.goodChecks ?? 0,
        legacy: { checkedAt: item.lastCheckedAt, findingsMd: item.lastFindingsMd },
        saved: site?.latestGood && checks ? checks.saved(site.latestGood.id) : [],
        notFit: site?.latestGood && checks ? checks.notFit(site.latestGood.id) : 0,
        pending: checks ? checks.pending(item.id) : 0,
        linkedIn: isLinkedInUrl(item.url),
        enabled,
        searching,
        assistantLabel: workspace?.assistantLabel ?? "Assistant",
        schedule: settings!.schedule,
        timeZone: timeZone ?? "UTC",
        now,
      });
      return <Disclosure key={item.id} id={watchlistRowId(item.id)} title={item.label} meta={<Meta cadence={item.cadence} view={view} />}>
        <div className="stack" style={{ gap: 10 }}>
          {view.kind === "report" ? <Report view={view} /> : <Markdown className="compact" content={view.findingsMd} fallback={view.emptyText ?? "No findings recorded yet."} />}
          {url && <a className="link small" href={url} target="_blank" rel="noreferrer">Open <ExternalLink size={12} style={{ display: "inline", verticalAlign: -1 }} aria-hidden /></a>}
          <SourceEditor source={{ id: item.id, cadence: item.cadence }} />
        </div>
      </Disclosure>;
    })}</WatchlistRows> : <EmptyState title="Nothing watched here">Add a careers page, job board search, or alert for your assistant to check.</EmptyState>}
  </>;
}
