import { VACANCIES_PER_SEARCH, webSearchGroups, webSearchLiveCount, webSearchOpened, webSearchOutcomes, webSearchPlace, webSearchUndecided, type WebSearchLater, type WebSearchReport } from "@/lib/web-search-report";

function Counts({ lines }: { lines: Array<{ label: string; count: number; reason?: true }> }) {
  return <dl className="outcomes">{lines.map(({ label, count, reason }) => <div className={reason && "why"} key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>;
}

/** What a finished search's web part covered: each role and place, then every vacancy once, first by whether it was opened, then by what came of it. */
export function WebSearchReportBody({ report, missedWhen, assistantLabel, later, rowTitle }: { report: WebSearchReport; missedWhen: string; assistantLabel: string; later?: WebSearchLater; rowTitle?: (askedAt: Date) => string }) {
  if (!report.known) return <div className="ck web-report"><p>No report was saved. We can’t tell which searches ran or how many vacancies {assistantLabel} considered.</p></div>;
  const { distinct } = report.vacancies;
  const opened = webSearchOpened(report);
  const live = webSearchLiveCount(report);
  const undecided = webSearchUndecided(report);
  return <div className="ck web-report">
    <div className="coverage">{webSearchGroups(report, missedWhen, assistantLabel, later, rowTitle).map((group) => <div key={group.heading}>
      <div className="ck-h">{group.heading}</div>
      {group.parts.map(({ pairs, note, since }) => <div className="part" key={report.pairs.indexOf(pairs[0])}>
        <ul className="pairs">{pairs.map((pair) => <li key={report.pairs.indexOf(pair)}><span>{pair.role}</span><span>{webSearchPlace(pair, report.pairs)}</span></li>)}</ul>
        {note && <p className={since ? "note follow since" : "note follow"}>{note}</p>}
      </div>)}
    </div>)}</div>
    <div className="counts">
      <div>
        <div className="ck-h">{distinct} distinct {distinct === 1 ? "vacancy" : "vacancies"}</div>
        {opened.length > 0 && <Counts lines={opened} />}
      </div>
      <div>
        {opened.length > 0 && <div className="ck-h">What came of {distinct === 1 ? "it" : "them"}</div>}
        <Counts lines={webSearchOutcomes(report)} />
      </div>
      {undecided && <p className="note">{undecided}</p>}
      {live && <p className="note">{live}</p>}
      <p className="note">{assistantLabel} checks the first {VACANCIES_PER_SEARCH} distinct vacancies each search returns and opens only the promising ones. It can still miss openings.</p>
    </div>
  </div>;
}
