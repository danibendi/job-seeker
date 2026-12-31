import { createHash } from "node:crypto";
import { LEGAL_FORMS, leadingPlace } from "./format";
import type { EffectiveSearchPolicy } from "./settings";
import { comparableTitle, plainRoleLink } from "./watchlist-sources";
import type { SkipReason, WebSearchEvidence, WebSearchGapReason, WebSearchPairState, WebSearchReport, WebSearchSkip } from "./web-search-report";

/** Time kept free at the end of a search to save what was found and finish. */
export const WEB_SEARCH_RESERVE_SECONDS = 60;

export type WebSearchTarget = {
  role: string;
  city: string;
  countryCode: string;
  mode: "office" | "remote";
  workModes: string[];
  radiusKm: number | null;
};

/**
 * Every role with every place, place by place: office places first (their
 * allowed work modes together), then the places used for remote work, which are
 * the office places when none are set. The same preferences always give the
 * same list, so a pair is known by its position in it.
 */
export function webSearchTargets(policy: Pick<EffectiveSearchPolicy, "roles" | "office" | "remote">): { targets: WebSearchTarget[]; skipped: WebSearchSkip | null } {
  const places: Array<Omit<WebSearchTarget, "role">> = [
    ...(policy.office.workModes.length ? policy.office.locations.map(({ city, countryCode, radiusKm }) => ({ city, countryCode, mode: "office" as const, workModes: [...policy.office.workModes], radiusKm })) : []),
    ...(policy.remote.enabled ? policy.remote.searchLocations.map(({ city, countryCode }) => ({ city, countryCode, mode: "remote" as const, workModes: [], radiusKm: null })) : []),
  ];
  if (!policy.roles.targets.length) return { targets: [], skipped: "no_roles" };
  if (!places.length) return { targets: [], skipped: "no_locations" };
  return { targets: places.flatMap((place) => policy.roles.targets.map((role) => ({ role, ...place }))), skipped: null };
}

/** Every city the preferences search, for office or remote work. */
export function searchedCities(policy: Pick<EffectiveSearchPolicy, "office" | "remote">) {
  return [...policy.office.locations, ...policy.remote.searchLocations].map(({ city }) => city);
}

/** What earlier searches under the same preferences did with a pair, by position. */
export type WebSearchPairHistory = {
  pairIndex: number;
  /** The search before this one left it unfinished. */
  missed: boolean;
  checkedAt: Date | null;
  /** When it was last checked, blocked or left unconfirmed. */
  attemptedAt: Date | null;
};

/**
 * The order to work in: pairs the last search left unfinished first, the least
 * recently attempted of them leading, then the others by how long ago they
 * were checked.
 */
export function orderWebSearchPairs(count: number, history: readonly WebSearchPairHistory[]) {
  const known = new Map(history.map((pair) => [pair.pairIndex, pair]));
  return Array.from({ length: count }, (_, pairIndex) => {
    const before = known.get(pairIndex);
    const missed = before?.missed ?? false;
    return { pairIndex, missed, at: (missed ? before?.attemptedAt : before?.checkedAt)?.getTime() ?? 0 };
  }).sort((left, right) => Number(right.missed) - Number(left.missed) || left.at - right.at || left.pairIndex - right.pairIndex)
    .map(({ pairIndex, missed }, runOrder) => ({ pairIndex, missed, runOrder }));
}

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * A search's words without case, spacing or punctuation, as their number and a
 * hash: both reports of one search give the same, and the number says how many
 * words of a text to compare with it.
 */
export function searchWordsHash(query: string) {
  const words = comparableTitle(query);
  return words ? `${words.split(" ").length}-${sha256(`query:${words}`).slice(0, 56)}` : null;
}

/** Longer than any answer a worker sends for a planned search. */
const MAX_ANSWER_CHARS = 20_000;
const QUOTES = "\"'`“”„‘’‚«»";
const ADDRESS_END = "[^\\s.,;:!?)\\]\"'”’»>]";
const OPERATOR = "(?:site|(?:all)?in(?:url|title|text|anchor)|filetype)";
/** What is taken out of an answer beside the searches themselves, in this order. */
const CLEAN_UP: ReadonlyArray<readonly [RegExp, string]> = [
  // A Markdown link keeps its text.
  [/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/gu, "$1"],
  // An address, unless it belongs to a search operator.
  [new RegExp(`(?<!\\b${OPERATOR}:"?)<?(?:\\b[a-z][a-z0-9+.-]*://|\\bwww\\.)\\S*${ADDRESS_END}>?`, "giu"), ""],
  // Search operators, such as site:careers.northstar-loom.example.
  [new RegExp(`[-(]*\\b${OPERATOR}:(?:"[^"]*"|\\S+)`, "giu"), "…"],
  // An address written without https://, told from a plain name by its path. "Node.js/React" is no address.
  [new RegExp(`(?<![\\p{L}\\p{N}.-])(?:[\\p{L}\\p{N}-]+\\.)+(?!js\\b)\\p{L}{2,}(?::\\d+)?[/?#](?:\\S*${ADDRESS_END})?`, "giu"), ""],
];

/** Replaces every run of words that is one of the searches known by their hashes with "…". */
function cutSearches(text: string, known: ReadonlySet<string>, sizes: readonly number[]) {
  const words = [...text.matchAll(/[\p{L}\p{N}\p{M}#+]+/gu)].flatMap((match) => comparableTitle(match[0]).split(" ").filter(Boolean).map((word) => ({ word, start: match.index, end: match.index + match[0].length })));
  const quoted = (start: number, end: number) => start > 0 && end < text.length && QUOTES.includes(text[start - 1]) && QUOTES.includes(text[end]);
  const cuts: Array<{ start: number; end: number }> = [];
  for (const size of sizes) {
    for (let from = 0; from + size <= words.length; from += 1) {
      const [start, end] = [words[from].start, words[from + size - 1].end];
      if (size < 3 && !quoted(start, end)) continue;
      if (known.has(searchWordsHash(words.slice(from, from + size).map(({ word }) => word).join(" "))!)) cuts.push({ start, end });
    }
  }
  // From the end, so earlier positions stay right. Overlapping ones go together.
  let open: { start: number; end: number } | null = null;
  const merged: Array<{ start: number; end: number }> = [];
  for (const cut of cuts.sort((left, right) => left.start - right.start)) {
    if (open && cut.start < open.end) open.end = Math.max(open.end, cut.end);
    else merged.push(open = { ...cut });
  }
  let rest = text;
  for (const { start, end } of merged.reverse()) rest = `${rest.slice(0, start)}…${rest.slice(end)}`;
  return rest;
}

/**
 * What an assistant wrote about its search, without the words it searched for
 * (known only by their hashes), search operators or links. One or two words are
 * taken out only between quotation marks: anywhere else they are ordinary text.
 */
export function withoutSearches(text: string, hashes: Iterable<string>) {
  const known = new Set(hashes);
  const sizes = [...new Set([...known].map((hash) => Number(hash.split("-")[0])))].sort((left, right) => right - left);
  let rest = cutSearches(text.slice(0, MAX_ANSWER_CHARS), known, sizes);
  for (const [pattern, replacement] of CLEAN_UP) {
    const next = rest.replace(pattern, replacement);
    // What was taken out may have stood between the words of a search.
    if (next !== rest) rest = cutSearches(next, known, sizes);
  }
  rest = rest.replace(new RegExp(`[${QUOTES}]*…(?:[\\s${QUOTES}]*…)*[${QUOTES}]*`, "gu"), "…").replace(/\(\s*\)/gu, "").replace(/[ \t]+([.,;:!?])/gu, "$1").replace(/,(?:\s*,)+/gu, ",").replace(/[ \t]{2,}/gu, " ").trim();
  return /[\p{L}\p{N}]/u.test(rest) ? rest : "";
}

/** `certain` keeps the parts of an address that may be more than tracking. */
function plainPage(link: string, certain: boolean) {
  const [, route = ""] = link.trim().match(/#(?!:~:)(.*(?:[/=]|\d{3}).*)$/) ?? [];
  return `${plainRoleLink(link.trim(), certain) ?? link.trim()}${route && `#${route}`}`;
}

/**
 * A page's address without tracking parts, so the two reports of one page give
 * the same hash. A part after "#" stays when it can name a vacancy of its own,
 * as in "#/vacancy/100"; "#apply" is a place on the page.
 */
export function pageLinkHash(link: string) {
  return sha256(`page:${plainPage(link, false)}`);
}

function comparableCompany(company: string) {
  return comparableTitle(company.toLowerCase().replace(LEGAL_FORMS, "")) || comparableTitle(company);
}

/** The same employer and job title, in any script: "C#" is not "C++", and two names that cannot be read never match. */
export function sameVacancy(left: { company: string; title: string }, right: { company: string; title: string }) {
  const [company, title] = [comparableCompany(left.company), comparableTitle(left.title)];
  return company !== "" && title !== "" && company === comparableCompany(right.company) && title === comparableTitle(right.title);
}

type Place = string | null | undefined;

/** Whether two places name different ones of the searched cities. One that names none of them says nothing. */
export function inAnotherCity(place: Place, other: Place, searched: readonly string[]) {
  const cities = [...new Set(searched.map(comparableTitle).filter(Boolean))].sort((left, right) => right.length - left.length);
  const [here, there] = [place, other].map((text) => {
    // The longest name first, and each part of a place read once: New York is not York.
    let rest = ` ${comparableTitle(text ?? "")} `;
    return cities.filter((city) => rest !== (rest = rest.replaceAll(` ${city} `, " | ")));
  });
  return here.length > 0 && there.length > 0 && !here.some((city) => there.includes(city));
}

/** Whether two places name the same city, however each is written: "London" and "Greater London, UK". One that names none agrees only with another such. */
export function sameCity(place: Place, other: Place, searched: readonly string[]) {
  if (inAnotherCity(place, other, searched)) return false;
  const [city, otherCity] = [place, other].map((text) => comparableTitle(leadingPlace(text)));
  if (!city || !otherCity) return city === otherCity;
  const names = (text: Place, name: string) => { const words = new Set(comparableTitle(text ?? "").split(" ")); return name.split(" ").every((word) => words.has(word)); };
  return names(other, city) || names(place, otherCity);
}

/**
 * Whether two saved links lead to one posting of one vacancy. Links that differ
 * only in tracking parts do. One that differs in "ref", "source" or "src" may
 * name another posting, so then the city decides: a vacancy saved twice can be
 * seen, one that was dropped cannot.
 */
export function samePosting(left: { url: string | null; company: string; title: string; location?: Place }, right: typeof left, searched: readonly string[]) {
  const [url, other] = [left.url ?? "", right.url ?? ""];
  return sameVacancy(left, right) && (plainPage(url, true) === plainPage(other, true) || (plainPage(url, false) === plainPage(other, false) && sameCity(left.location, right.location, searched)));
}

/** One vacancy's employer, title and city, or null when it does not say enough to be told apart. */
export function vacancyIdentityHash(company: string, title: string, place?: Place) {
  const parts = [comparableCompany(company), comparableTitle(title), comparableTitle(leadingPlace(place))];
  return parts[0] && parts[1] ? sha256(`vacancy:${parts.join("::")}`) : null;
}

export const NO_WEB_SEARCH_EVIDENCE: WebSearchEvidence = { calls: {}, pages: [], total: {}, opened: {}, listed: {} };

export type RecordedPair = { id: string; runOrder: number; outcome: string | null; queryHash: string | null; attempt: number | null; recordedAt: Date | null };

/**
 * Gives each recorded pair the web call that vouches for it, when the worker
 * saw one: those words searched in the same attempt, under the same plan. Each
 * call vouches for one pair, the one recorded first. A blocked search may leave
 * no words behind, so a call that failed without any also vouches for it, and
 * takes the recorded words. What is once given is stored and stays, whatever is
 * reported or recorded later.
 */
export function matchWebCalls(pairs: readonly RecordedPair[], evidence: WebSearchEvidence, plan: number): WebSearchEvidence {
  const calls = { ...evidence.calls };
  const backed = new Set(Object.values(calls).map((call) => call.pair));
  const waiting = pairs.filter((pair) => pair.outcome !== null && !backed.has(pair.id))
    .sort((left, right) => (left.recordedAt?.getTime() ?? 0) - (right.recordedAt?.getTime() ?? 0) || left.runOrder - right.runOrder);
  for (const pair of waiting) {
    const free = Object.entries(calls).filter(([key, call]) => call.pair === undefined && call.plan === plan && Number(key.split(":")[0]) === pair.attempt);
    const named = free.filter(([, call]) => call.words !== "" && call.words === pair.queryHash);
    const match = pair.outcome === "blocked"
      ? named.find(([, call]) => call.failed) ?? free.find(([, call]) => call.words === "" && call.failed) ?? named[0]
      : named.find(([, call]) => !call.failed);
    if (match) calls[match[0]] = { ...match[1], words: match[1].words || pair.queryHash!, pair: pair.id };
  }
  return { ...evidence, calls };
}

/** The evidence once a pair's record is replaced: its search was used either way, and may vouch again for a record of the same words. */
export function releaseWebCall(evidence: WebSearchEvidence, pairId: string): WebSearchEvidence {
  const calls = Object.entries(evidence.calls).map(([key, call]) => [key, call.pair === pairId ? { ...call, pair: undefined } : call]);
  return { ...evidence, calls: Object.fromEntries(calls) };
}

/** How many live searches each attempt used: the calls it named, or the worker's own count when some were never told apart. */
function searchesByAttempt(evidence: WebSearchEvidence) {
  const used: Record<string, number> = {};
  for (const key of Object.keys(evidence.calls)) used[key.split(":")[0]] = (used[key.split(":")[0]] ?? 0) + 1;
  for (const [attempt, total] of Object.entries(evidence.total)) used[attempt] = Math.max(used[attempt] ?? 0, total);
  return used;
}

/** Whether the words of every search an attempt made are known, so they can be found in what its assistant wrote. */
export function knowsSearchWords(evidence: WebSearchEvidence, attempt: number) {
  const named = Object.entries(evidence.calls).filter(([key, call]) => key.startsWith(`${attempt}:`) && call.words !== "").length;
  return named >= (searchesByAttempt(evidence)[attempt] ?? 0);
}

/** What can be said about each pair, and how many live searches were used, from calls already matched. */
export function settleWebSearch(pairs: readonly RecordedPair[], evidence: WebSearchEvidence) {
  const backed = new Set(Object.values(evidence.calls).map((call) => call.pair));
  const states = new Map<string, WebSearchPairState>(pairs.map((pair) => [
    pair.id, pair.outcome === null ? "untried" : !backed.has(pair.id) ? "unconfirmed" : pair.outcome === "blocked" ? "blocked" : "checked",
  ]));
  return {
    states,
    /** Live searches used so far in every attempt, blocked ones included, in whatever order they were reported and recorded. */
    used: Object.values(searchesByAttempt(evidence)).reduce((total, count) => total + count, 0),
  };
}

export type RecordedVacancy = {
  linkHash: string;
  identityHash: string | null;
  openedHash: string | null;
  known: boolean;
  verified: boolean;
  jobId: string | null;
  reason: string | null;
};

/** A job this search verifiably saved, by the same marks as a recorded vacancy. */
export type SavedVacancy = { jobId: string; linkHash: string | null; identityHash: string | null; watchlist: boolean };

/**
 * Each vacancy once, however many searches returned it: new when this search
 * saved it, already known when it was in Jobs or a Watchlist site brought it,
 * otherwise skipped with the first reason given. What was saved decides, so a
 * job saved after its vacancy was recorded as skipped is new, and one that no
 * record mentions still counts. `unfinished` says that a search ran whose
 * vacancies are not among the records, so other pages it opened are named too.
 * `unlisted` pages are known only by their number, so a saved job whose own page
 * was not named may be one of them.
 */
export function countWebVacancies(records: readonly RecordedVacancy[], context: { saved: readonly SavedVacancy[]; pages: ReadonlySet<string>; unfinished?: boolean; unlisted?: number }): WebSearchReport["vacancies"] {
  const nodes = [
    ...records.map((record) => ({ ...record, record: true })),
    ...context.saved.map((job) => ({ jobId: job.jobId, linkHash: job.linkHash, identityHash: job.identityHash, openedHash: null, known: true, verified: true, reason: null, record: false })),
  ];
  const parent = nodes.map((_, index) => index);
  const root = (index: number): number => parent[index] === index ? index : (parent[index] = root(parent[index]));
  const owner = new Map<string, number>();
  nodes.forEach((node, index) => {
    for (const key of [node.linkHash && `l:${node.linkHash}`, node.identityHash && `i:${node.identityHash}`, node.jobId && `j:${node.jobId}`]) {
      if (!key) continue;
      const first = owner.get(key);
      if (first === undefined) owner.set(key, index);
      else parent[Math.max(root(first), root(index))] = Math.min(root(first), root(index));
    }
  });
  // The page opened to judge a copy is another record's or a saved job's own page. One opened for several vacancies is a list of them.
  const openers = new Map<string, Set<number>>();
  nodes.forEach((node, index) => { if (node.openedHash) openers.set(node.openedHash, (openers.get(node.openedHash) ?? new Set<number>()).add(root(index))); });
  for (const [hash, [opener, ...others]] of openers) {
    const own = owner.get(`l:${hash}`);
    if (own !== undefined && !others.length) parent[Math.max(root(own), root(opener))] = Math.min(root(own), root(opener));
  }
  const groups = new Map<number, typeof nodes>();
  nodes.forEach((node, index) => groups.set(root(index), [...(groups.get(root(index)) ?? []), node]));

  const saved = new Map(context.saved.map((job) => [job.jobId, job]));
  const isNew = (jobId: string) => saved.get(jobId)?.watchlist === false;
  const counts: WebSearchReport["vacancies"] = { distinct: 0, opened: 0, new: 0, known: 0, skipped: {} };
  let unnamed = 0;
  for (const group of groups.values()) {
    const found = group.filter((node) => node.record);
    // Two jobs that look alike are still two jobs.
    const jobs = [...new Set(group.flatMap((node) => node.jobId ? [node.jobId] : []))].filter((jobId) => found.length > 0 || isNew(jobId));
    const read = group.some((node) => (node.linkHash !== null && context.pages.has(node.linkHash)) || (node.openedHash !== null && context.pages.has(node.openedHash)));
    for (const jobId of jobs) {
      counts.distinct += 1;
      if (isNew(jobId)) counts.new += 1;
      else counts.known += 1;
      if (read) counts.opened += 1;
      else if (group.some((node) => node.jobId === jobId && node.verified)) {
        counts.opened += 1;
        unnamed += 1;
      }
    }
    if (jobs.length || !found.length) continue;
    counts.distinct += 1;
    if (read) counts.opened += 1;
    if (found.some((node) => node.known)) counts.known += 1;
    else {
      const reason = (found[0].reason ?? "other") as SkipReason;
      counts.skipped[reason] = (counts.skipped[reason] ?? 0) + 1;
    }
  }
  const accounted = new Set(nodes.flatMap((node) => [node.linkHash, node.openedHash]));
  const undecided = Math.max(0, (context.unlisted ?? 0) - unnamed) + (context.unfinished ? [...context.pages].filter((page) => !accounted.has(page)).length : 0);
  if (undecided) counts.undecided = undecided;
  return counts;
}

/** Why pairs are left over, the most useful reason first; null when every pair was checked. */
export function webSearchGapReason(input: {
  states: readonly WebSearchPairState[];
  /** Live searches seen or claimed. */
  used: number;
  limit: number;
  stopReason: WebSearchGapReason | null;
  unreadable: boolean;
}): WebSearchGapReason | null {
  const count = (state: WebSearchPairState) => input.states.filter((value) => value === state).length;
  if (count("checked") === input.states.length) return null;
  if (input.unreadable) return "unreported";
  if (input.stopReason) return input.stopReason;
  if (count("untried") && input.used >= input.limit) return "search_limit";
  if (count("blocked")) return "blocked";
  if (count("unconfirmed")) return "unconfirmed";
  return "stopped_early";
}
