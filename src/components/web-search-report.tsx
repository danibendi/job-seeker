import { VACANCIES_PER_SEARCH, webSearchGroups, webSearchLiveCount, webSearchOpened, webSearchOutcomes, webSearchPlace, webSearchUndecided, type WebSearchLater, type WebSearchReport } from "@/lib/web-search-report";

/** What a finished search's web part covered: each role and place, then what came of every vacancy. */
export function WebSearchReportBody({ report, missedWhen, assistantLabel, later, rowTitle }: { report: WebSearchReport; missedWhen: string; assistantLabel: string; later?: WebSearchLater; rowTitle?: (askedAt: Date) => string }) {
  if (!report.known) return <div className="ck web-report"><p>No report was saved. We can’t tell which searches ran or how many vacancies {assistantLabel} considered.</p></div>;
  const { distinct } = report.vacancies;
  const opened = webSearchOpened(report, assistantLabel);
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
        <dl className="outcomes">{webSearchOutcomes(report).map(({ label, count, reason }) => <div className={reason && "why"} key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
      </div>
      {opened && <p className="note">{opened}</p>}
      {undecided && <p className="note">{undecided}</p>}
      {live && <p className="note">{live}</p>}
      <p className="note">{assistantLabel} checks the first {VACANCIES_PER_SEARCH} distinct vacancies each search returns. It can still miss openings.</p>
    </div>
  </div>;
}
