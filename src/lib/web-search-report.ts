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
  vacancies: {
    distinct: number;
    opened: number;
    new: number;
    known: number;
    skipped: Partial<Record<SkipReason, number>>;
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

/** How many of the vacancies were opened and how many judged unopened: they add up to all of them, as the outcomes do. */
export function webSearchOpened({ vacancies }: WebSearchReport): Array<{ label: string; count: number }> {
  const closed = vacancies.distinct - vacancies.opened;
  return vacancies.distinct ? [{ label: "Opened", count: vacancies.opened }, ...(closed > 0 ? [{ label: "Not opened", count: closed }] : [])] : [];
}

/** One line for each result, then why the skipped ones were. New matches always shows; other lines only when they count something. */
export function webSearchOutcomes(report: WebSearchReport): Array<{ label: string; count: number; reason?: true }> {
  const { vacancies } = report;
  const reasons = SKIP_REASONS.flatMap((reason) => vacancies.skipped[reason] ? [{ label: SKIP_LABELS[reason], count: vacancies.skipped[reason], reason: true as const }] : []);
  return [
    { label: "New matches", count: vacancies.new },
    ...(vacancies.known ? [{ label: "Already known", count: vacancies.known }] : []),
    ...(reasons.length ? [{ label: "Skipped", count: reasons.reduce((sum, { count }) => sum + count, 0) }, ...reasons] : []),
  ];
}

/**
 * The gaps of a report that were checked since, by their place in its `pairs`,
 * each with when the search that did was asked for: a date, or the words of its
 * row. Null instead when that was an older search tried again. No map at all
 * while no other search has ended since.
 */
export type WebSearchLater<When = Date> = ReadonlyMap<number, When | null> | null;

/** One heading's pairs, split only where the note under them differs. */
export type WebSearchGroup = { heading: string; parts: Array<{ pairs: WebSearchReportPair[]; note?: string; since?: true }> };

/**
 * The report's lists: what was checked (gaps from the search before first),
 * what was blocked and what is left. `missedWhen` says when that search was,
 * for example "yesterday". The gaps come first next time, or, once another
 * search has ended, a note says which search checked them.
 */
export function webSearchGroups(report: WebSearchReport, missedWhen: string, assistantLabel: string, later: WebSearchLater<string> = null): WebSearchGroup[] {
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
  const groups: Array<{ heading: string; pairs: WebSearchReportPair[]; note?: string }> = [
    { heading: `Checked first · missed ${missedWhen}`, pairs: caughtUp },
    { heading: caughtUp.length ? "Checked next" : "Checked", pairs: rest },
    { heading: `${loose ? "Not finished" : "Not tried"}${next}`, pairs: untried },
    { heading: `Not confirmed${next}`, pairs: unconfirmed },
    {
      heading: "Blocked", pairs: blocked,
      note: later ? undefined : `${assistantLabel} will retry ${blocked.length === 1 ? "this one" : "these"} ${untried.length ? "next time" : "first next time"}.`,
    },
  ];
  return groups.filter((group) => group.pairs.length > 0).map(({ heading, pairs, note }) => ({ heading, parts: later ? checkedSince(report, pairs, later) : [{ pairs, note }] }));
}

/** An older report's pairs by the search that checked them since. */
function checkedSince(report: WebSearchReport, pairs: WebSearchReportPair[], later: ReadonlyMap<number, string | null>): WebSearchGroup["parts"] {
  const parts = new Map<string | null | undefined, WebSearchReportPair[]>();
  for (const pair of pairs) {
    const when = later.get(report.pairs.indexOf(pair));
    parts.set(when, [...(parts.get(when) ?? []), pair]);
  }
  return [...parts].map(([when, some]) => {
    if (when === undefined) return { pairs: some, ...(parts.size > 1 ? { note: "Not checked since.", since: true as const } : {}) };
    const count = some.length;
    const subject = parts.size > 1 ? (count === 1 ? "This one was checked" : `These ${count} were checked`)
      : count === 1 ? "Checked" : count === 2 ? "Both checked" : `All ${count} checked`;
    return { pairs: some, since: true as const, note: `${subject} ${when === null ? "later, when an older search was tried again" : `in a later search: ${when.replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())}`}.` };
  });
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

/** Pages a search opened, without anything on record about what they showed. */
export function webSearchUndecided(report: WebSearchReport) {
  const count = report.vacancies.undecided ?? 0;
  return count ? `${plural(count, "more page was", "more pages were")} opened, but what ${count === 1 ? "it" : "they"} showed was not recorded.` : null;
}
