import { VACANCIES_PER_SEARCH, webSearchGroups, webSearchLiveCount, webSearchOutcomes, webSearchPlace, webSearchUndecided, type WebSearchReport } from "@/lib/web-search-report";

function vacancies(count: number) {
  return `${count} distinct ${count === 1 ? "vacancy" : "vacancies"}`;
}

/** What a finished search's web part covered: each role and place, then every vacancy once. `later`: the reports of the searches that ended after it. */
export function WebSearchReportBody({ report, missedWhen, assistantLabel, later = [] }: { report: WebSearchReport; missedWhen: string; assistantLabel: string; later?: readonly WebSearchReport[] }) {
  if (!report.known) return <div className="ck web-report"><p>No report was saved. We can’t tell which searches ran or how many vacancies {assistantLabel} considered.</p></div>;
  const live = webSearchLiveCount(report);
  const undecided = webSearchUndecided(report);
  return <div className="ck web-report">
    {webSearchGroups(report, missedWhen, assistantLabel, later).map((group) => <div key={group.heading}>
      <div className="ck-h">{group.heading}</div>
      <ul className="pairs">{group.pairs.map((pair) => {
        const place = webSearchPlace(pair, report.pairs);
        return <li key={`${pair.role} ${place}`}><span>{pair.role}</span><span>{place}</span></li>;
      })}</ul>
      {group.note && <p className="note follow">{group.note}</p>}
    </div>)}
    <div className="counts">
      <div className="ck-h">{vacancies(report.vacancies.distinct)} · {report.vacancies.opened} opened</div>
      <dl className="outcomes">{webSearchOutcomes(report).map(({ label, count, reason }) => <div className={reason && "why"} key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
    </div>
    {undecided && <p className="note">{undecided}</p>}
    {live && <p className="note">{live}</p>}
    <p className="note">{assistantLabel} checks the first {VACANCIES_PER_SEARCH} distinct vacancies each search returns and opens only the promising ones, so some are skipped unopened. It can still miss openings.</p>
  </div>;
}
