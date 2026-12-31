/**
 * What a public web search covered, as Activity → Searches shows it. Types and
 * wording only, so a screen can use it without reaching the server's modules.
 */

export const WEB_SEARCH_LIMIT = 12;
export const VACANCIES_PER_SEARCH = 5;

/** Why a vacancy was not saved, in the order the report lists them. */
export const SKIP_REASONS = ["location", "work_mode", "role", "language", "excluded", "fit", "closed", "unverified", "other"] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

/** Why a search ended with role and place pairs left over. */
export const WEB_SEARCH_GAP_REASONS = ["time_limit", "search_limit", "vacancy_limit", "posting_limit", "blocked", "unconfirmed", "unreported", "stopped_early"] as const;
export type WebSearchGapReason = (typeof WEB_SEARCH_GAP_REASONS)[number];

export type WebSearchSkip = "no_roles" | "no_locations";

/** checked: seen by the worker and recorded; unconfirmed: only recorded; untried: neither. */
export type WebSearchPairState = "checked" | "blocked" | "unconfirmed" | "untried";

/** What the worker saw the assistant do, as hashes and counts. */
export type WebSearchEvidence = {
  /**
   * Finished live searches by `<attempt>:<number>`, each with a hash of its
   * words. One that failed without saying what for has none until a record of a
   * blocked search claims it. `plan` is the plan it ran under, and `pair` the
   * role and place it vouches for.
   */
  calls: Record<string, { words: string; plan: number; failed?: true; pair?: string }>;
  /** Pages opened since an attempt's first live search. */
  pages: string[];
  /** Live searches the worker counted, by attempt, also when it could not say in time what they were. */
  total: Record<string, number>;
  /** Pages the worker counted, by attempt, and how many of them it has named so far. */
  opened: Record<string, number>;
  listed: Record<string, number>;
  /** The last attempt whose assistant program did not say what it searched for. */
  unreadable?: number;
};

export type WebSearchReportPair = {
  role: string;
  city: string;
  countryCode: string;
  mode: "office" | "remote";
  workModes: string[];
  state: WebSearchPairState;
  /** The search before left it unfinished, so it came first. */
  missed: boolean;
};

export type WebSearchReport = {
  version: 1;
  skipped: WebSearchSkip | null;
  pairs: WebSearchReportPair[];
  /** The most live searches this run could use. */
  limit: number;
  /** Live searches the worker saw, including any beyond one for each pair. */
  searches: number;
  reason: WebSearchGapReason | null;
  /** False when neither the worker nor the assistant left any trace of progress. */
  known: boolean;
  previousRunAt: string | null;
  /** New jobs this search saved from Watchlist sites, which its vacancies count as known; left out when that is none. */
  watchlistNew?: number;
  vacancies: {
    distinct: number;
    opened: number;
    new: number;
    known: number;
    skipped: Partial<Record<SkipReason, number>>;
    /** How many of the skipped ones were opened; left out when that is none, or not certain. */
    openedSkipped?: number;
    /** Pages opened that could not be matched to a vacancy: their search was not finished, or the report naming them never arrived. */
    undecided?: number;
  };
};

export function checkedPairs(report: WebSearchReport) {
  return report.pairs.filter((pair) => pair.state === "checked").length;
}

export function webSearchComplete(report: WebSearchReport) {
  return report.skipped === null && checkedPairs(report) === report.pairs.length;
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** "2 of 4 web searches". */
export function webSearchProgress(report: WebSearchReport) {
  return `${checkedPairs(report)} of ${plural(report.pairs.length, "web search", "web searches")}`;
}

export function webSearchSkipLabel(reason: WebSearchSkip) {
  return reason === "no_roles" ? "No target roles set" : "No search locations set";
}

/** The reason a search left pairs unfinished, in the job seeker's words. */
export function webSearchGapLabel(report: WebSearchReport): string | null {
  const count = (state: WebSearchPairState) => report.pairs.filter((pair) => pair.state === state).length;
  switch (report.reason) {
    case "time_limit": return "Time limit reached";
    // A lower limit than the usual one comes from the page limit an operator set.
    case "search_limit": return report.limit < WEB_SEARCH_LIMIT ? "Page limit reached" : `${report.limit}-search limit reached`;
    case "vacancy_limit": return "Vacancy limit reached";
    case "posting_limit": return "Posting limit reached";
    case "blocked": return `${plural(count("blocked"), "search", "searches")} blocked`;
    case "unconfirmed": return `${plural(count("unconfirmed"), "search", "searches")} not confirmed`;
    case "unreported": return "Searches could not be confirmed";
    case "stopped_early": return "Stopped early";
    default: return null;
  }
}

/** "1 new web match", or that this sample had none. */
export function webSearchMatches(report: WebSearchReport) {
  return report.vacancies.new ? plural(report.vacancies.new, "new web match", "new web matches") : "No matches in this sample";
}

/** "1 new Watchlist match": what the same search saved from Watchlist sites, told apart from what the web gave. Nothing when that is none. */
export function webSearchWatchlistMatches(report: WebSearchReport) {
  return report.watchlistNew ? [plural(report.watchlistNew, "new Watchlist match", "new Watchlist matches")] : [];
}

const WORK_MODE_LABELS: Record<string, string> = { onsite: "On-site", hybrid: "Hybrid" };

/** "London · Hybrid"; the country is added only when two places share the city's name. */
export function webSearchPlace(pair: WebSearchReportPair, pairs: readonly WebSearchReportPair[]) {
  const twin = pairs.some((other) => other.city.toLowerCase() === pair.city.toLowerCase() && other.countryCode !== pair.countryCode);
  const modes = pair.mode === "remote" ? "Remote" : pair.workModes.map((mode, index) => {
    const label = WORK_MODE_LABELS[mode] ?? mode;
    return index ? label.toLowerCase() : label;
  }).join(" or ");
  return `${pair.city}${twin ? ` (${pair.countryCode})` : ""} · ${modes}`;
}

const SKIP_LABELS: Record<SkipReason, string> = {
  location: "Outside your area",
  work_mode: "Different work mode",
  role: "Different kind of role",
  language: "Needs another language",
  excluded: "On your exclusion list",
  fit: "Below your fit score",
  closed: "Closed",
  unverified: "Couldn’t verify",
  other: "Other reasons",
};

function skippedTotal(report: WebSearchReport) {
  return Object.values(report.vacancies.skipped).reduce((sum, count) => sum + count, 0);
}

/** New, known and skipped always show, so that two reports compare line by line and add up to the vacancies; then why the skipped ones were. */
export function webSearchOutcomes(report: WebSearchReport): Array<{ label: string; count: number; reason?: true }> {
  const { vacancies } = report;
  const reasons = SKIP_REASONS.flatMap((reason) => vacancies.skipped[reason] ? [{ label: SKIP_LABELS[reason], count: vacancies.skipped[reason], reason: true as const }] : []);
  return [
    { label: "New matches", count: vacancies.new },
    { label: "Already known", count: vacancies.known },
    { label: "Skipped", count: skippedTotal(report) },
    ...reasons,
  ];
}

/** The search that checked a gap later. `older` when it was asked for before the search that left the gap, and ran after it. */
export type WebSearchCatchUp = { taskId: string; askedAt: Date; older: boolean };

/** The gaps of a report that were checked since, by their place in its `pairs`. Null while no other search has ended since. */
export type WebSearchLater = ReadonlyMap<number, WebSearchCatchUp> | null;

/** One heading's pairs, split only where the note under them differs. */
export type WebSearchGroup = { heading: string; parts: Array<{ pairs: WebSearchReportPair[]; note?: string; since?: true }> };

/**
 * The report's lists: what was checked (gaps from the search before first),
 * what was blocked and what is left. `missedWhen` says when that search was,
 * for example "yesterday". The gaps come first next time, or, once another
 * search has ended, a note says which search checked them; `rowTitle` gives the
 * words of that search's own row.
 */
export function webSearchGroups(report: WebSearchReport, missedWhen: string, assistantLabel: string, later: WebSearchLater = null, rowTitle: (askedAt: Date) => string = String): WebSearchGroup[] {
  const by = (state: WebSearchPairState) => report.pairs.filter((pair) => pair.state === state);
  const checked = by("checked");
  const caughtUp = checked.filter((pair) => pair.missed);
  const rest = checked.filter((pair) => !pair.missed);
  const blocked = by("blocked");
  const untried = by("untried");
  // The worker saw more searches than the ones recorded, so a pair without a record may have been searched.
  const loose = report.searches > checked.length + blocked.length;
  const next = later ? "" : " · first next time";
  const unconfirmed = by("unconfirmed");
  const gap = (pairs: WebSearchReportPair[], note?: string) => later ? checkedSince(report, pairs, later, rowTitle) : [{ pairs, note }];
  const groups: WebSearchGroup[] = [
    { heading: `Checked first · missed ${missedWhen}`, parts: [{ pairs: caughtUp }] },
    { heading: caughtUp.length ? "Checked next" : "Checked", parts: [{ pairs: rest }] },
    { heading: `${loose ? "Not finished" : "Not tried"}${next}`, parts: gap(untried) },
    { heading: `Not confirmed${next}`, parts: gap(unconfirmed) },
    { heading: "Blocked", parts: gap(blocked, `${assistantLabel} will retry ${blocked.length === 1 ? "this one" : "these"} ${untried.length ? "next time" : "first next time"}.`) },
  ];
  return groups.filter((group) => group.parts.some((part) => part.pairs.length > 0));
}

/** An older report's gaps by the search that checked them since. */
function checkedSince(report: WebSearchReport, gaps: WebSearchReportPair[], later: NonNullable<WebSearchLater>, rowTitle: (askedAt: Date) => string): WebSearchGroup["parts"] {
  const parts = new Map<string | undefined, { pairs: WebSearchReportPair[]; by?: WebSearchCatchUp }>();
  for (const pair of gaps) {
    const by = later.get(report.pairs.indexOf(pair));
    parts.set(by?.taskId, { pairs: [...(parts.get(by?.taskId)?.pairs ?? []), pair], by });
  }
  return [...parts.values()].map(({ pairs, by }) => {
    if (!by) return { pairs, since: true, note: "Not checked since." };
    const subject = parts.size > 1 ? (pairs.length === 1 ? "This one was checked" : `These ${pairs.length} were checked`)
      : pairs.length === 1 ? "Checked" : pairs.length === 2 ? "Both checked" : `All ${pairs.length} checked`;
    const row = rowTitle(by.askedAt).replace(/^(Today|Yesterday)/, (day) => day.toLowerCase());
    return { pairs, since: true, note: `${subject} ${by.older ? `later, when the search of ${row} ran` : `in a later search: ${row}`}.` };
  });
}

/** For the closed row of a search that left gaps: that later searches checked every one of them. */
export function webSearchCaughtUp(report: WebSearchReport, later: WebSearchLater) {
  const gaps = report.pairs.flatMap((pair, index) => pair.state === "checked" ? [] : [index]);
  if (!report.known || !later || !gaps.length || !gaps.every((index) => later.has(index))) return null;
  return gaps.length === 1 ? "The one missed was checked later" : `The ${gaps.length} missed were checked later`;
}

/**
 * How many live searches really ran, when that is not one for each role and
 * place: words tried twice, or a last batch that went past the limit.
 */
export function webSearchLiveCount(report: WebSearchReport) {
  const accounted = report.pairs.filter((pair) => pair.state === "checked" || pair.state === "blocked").length;
  if (report.searches === accounted) return null;
  return `${plural(report.searches, "live search", "live searches")} ran${report.searches > report.limit ? `, over the limit of ${report.limit}` : ""}.`;
}

/**
 * How many of the vacancies were opened, as a sentence that names their total:
 * under the outcomes, "14 of them" reads as 14 of the skipped ones. How many of
 * the skipped ones were opened comes with it. It gives no reason for the others,
 * which may have been judged from the search result or have a page that did not
 * load.
 */
export function webSearchOpened(report: WebSearchReport, assistantLabel: string) {
  const { distinct, opened, undecided } = report.vacancies;
  // A page opened for an unknown vacancy may have been one of these.
  if (!distinct || (undecided && !opened)) return null;
  if (distinct === 1) return `${assistantLabel} ${opened ? "opened" : "did not open"} the vacancy.`;
  if (opened === distinct) return `${assistantLabel} opened ${distinct === 2 ? "both" : `all ${distinct}`} vacancies.`;
  return `${assistantLabel} opened ${opened || "none"} of the ${distinct} vacancies${openedOfSkipped(report)}.`;
}

function openedOfSkipped(report: WebSearchReport) {
  const { distinct, openedSkipped } = report.vacancies;
  const total = skippedTotal(report);
  if (!openedSkipped || total === distinct) return "";
  if (openedSkipped < total) return `, including ${openedSkipped} of the ${total} it skipped`;
  return `, including ${total === 1 ? "the one" : total === 2 ? "both" : `all ${total}`} it skipped`;
}

/** Pages a search opened, without anything on record about what they showed. */
export function webSearchUndecided({ vacancies: { opened, undecided = 0 } }: WebSearchReport) {
  if (!undecided) return null;
  const pages = `${undecided} ${opened ? "more " : ""}${undecided === 1 ? "page was" : "pages were"}`;
  return `${pages} opened, but what ${undecided === 1 ? "it" : "they"} showed was not recorded.`;
}
