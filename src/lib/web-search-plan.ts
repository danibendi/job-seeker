import { createHash } from "node:crypto";
import { LEGAL_FORMS } from "./format";
import type { EffectiveSearchPolicy } from "./settings";
import { assistantRoleId, comparableTitle } from "./watchlist-sources";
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

/** A search's words without case, spacing or punctuation: both reports of one search give the same hash. */
export function searchWordsHash(query: string) {
  const words = comparableTitle(query);
  return words ? sha256(`query:${words}`) : null;
}

/** A page's address without tracking parts, so the two reports of one page give the same hash. */
export function pageLinkHash(link: string) {
  return sha256(`page:${assistantRoleId(link.trim()) ?? link.trim()}`);
}

function comparableCompany(company: string) {
  return comparableTitle(company.toLowerCase().replace(LEGAL_FORMS, "")) || comparableTitle(company);
}

/** The same employer and job title, in any script: "C#" is not "C++", and two names that cannot be read never match. */
export function sameVacancy(left: { company: string; title: string }, right: { company: string; title: string }) {
  const [company, title] = [comparableCompany(left.company), comparableTitle(left.title)];
  return company !== "" && title !== "" && company === comparableCompany(right.company) && title === comparableTitle(right.title);
}

/** One vacancy's employer, title and city, or null when it does not say enough to be told apart. */
export function vacancyIdentityHash(company: string, title: string, place?: string | null) {
  const parts = [comparableCompany(company), comparableTitle(title), comparableTitle((place ?? "").split(/[·,–—|-]/)[0])];
  return parts[0] && parts[1] ? sha256(`vacancy:${parts.join("::")}`) : null;
}

export const NO_WEB_SEARCH_EVIDENCE: WebSearchEvidence = { searches: {}, pages: [], failed: {}, spent: {}, total: {}, opened: {} };

const sum = (counts: Record<string, number>) => Object.values(counts).reduce((total, count) => total + count, 0);

export function failedWebCalls(evidence: WebSearchEvidence) {
  return sum(evidence.failed);
}

export type RecordedPair = { id: string; runOrder: number; outcome: string | null; queryHash: string | null; attempt: number | null; recordedAt: Date | null };

/**
 * What can be said about each pair, and how many live searches were used.
 *
 * A pair is checked only when the assistant recorded it and the worker saw
 * those words searched in the same attempt, under the same plan. Each live
 * search vouches for one pair, the one recorded first. A blocked search may
 * leave no words behind, so it also counts when the worker saw a web call fail
 * in that attempt that nothing else accounts for.
 */
export function settleWebSearch(pairs: readonly RecordedPair[], evidence: WebSearchEvidence, plan: number) {
  const seen = Object.entries(evidence.searches).map(([key, search]) => ({ ...search, attempt: Number(key.split(":")[0]), taken: false }));
  const failuresLeft = new Map(Object.entries(evidence.failed).map(([attempt, count]) => [Number(attempt), count - (evidence.spent[attempt] ?? 0)]));
  const states = new Map<string, WebSearchPairState>();
  /** Pairs whose blocked search is known only from a failed call. */
  const silent: RecordedPair[] = [];
  for (const pair of [...pairs].sort((left, right) => (left.recordedAt?.getTime() ?? 0) - (right.recordedAt?.getTime() ?? 0) || left.runOrder - right.runOrder)) {
    if (pair.outcome === null || pair.attempt === null) { states.set(pair.id, "untried"); continue; }
    const blocked = pair.outcome === "blocked";
    const proof = seen.find((search) => !search.taken && search.plan === plan && search.attempt === pair.attempt && search.words !== "" && search.words === pair.queryHash && (blocked || !search.failed));
    const failures = failuresLeft.get(pair.attempt) ?? 0;
    if (proof) {
      proof.taken = true;
      states.set(pair.id, blocked ? "blocked" : "checked");
    } else if (blocked && failures > 0) {
      failuresLeft.set(pair.attempt, failures - 1);
      silent.push(pair);
      states.set(pair.id, "blocked");
    } else states.set(pair.id, "unconfirmed");
  }
  const counted: Record<string, number> = {};
  for (const { attempt } of seen) counted[attempt] = (counted[attempt] ?? 0) + 1;
  for (const [attempt, total] of Object.entries(evidence.total)) counted[attempt] = Math.max(counted[attempt] ?? 0, total);
  return {
    states,
    /** Live searches used so far in every attempt, blocked ones that left no words included. */
    used: sum(counted) + sum(evidence.spent) + silent.length,
    /** Failed calls of an attempt that no pair accounts for. */
    failuresLeft: (attempt: number) => failuresLeft.get(attempt) ?? 0,
    silent,
  };
}

/** The evidence once these pairs' records go: a blocked search that was used stays used. */
export function keepBlockedUse(evidence: WebSearchEvidence, gone: ReadonlyArray<Pick<RecordedPair, "attempt">>): WebSearchEvidence {
  const spent = { ...evidence.spent };
  for (const { attempt } of gone) if (attempt !== null) spent[attempt] = (spent[attempt] ?? 0) + 1;
  return { ...evidence, spent };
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
 * record mentions still counts.
 */
export function countWebVacancies(records: readonly RecordedVacancy[], context: { saved: readonly SavedVacancy[]; pages: ReadonlySet<string> }): WebSearchReport["vacancies"] {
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
  const groups = new Map<number, typeof nodes>();
  nodes.forEach((node, index) => groups.set(root(index), [...(groups.get(root(index)) ?? []), node]));

  const saved = new Map(context.saved.map((job) => [job.jobId, job]));
  const isNew = (jobId: string) => saved.get(jobId)?.watchlist === false;
  const counts: WebSearchReport["vacancies"] = { distinct: 0, opened: 0, new: 0, known: 0, skipped: {} };
  for (const group of groups.values()) {
    const found = group.filter((node) => node.record);
    // Two jobs that look alike are still two jobs.
    const jobs = [...new Set(group.flatMap((node) => node.jobId ? [node.jobId] : []))].filter((jobId) => found.length > 0 || isNew(jobId));
    const read = group.some((node) => (node.linkHash !== null && context.pages.has(node.linkHash)) || (node.openedHash !== null && context.pages.has(node.openedHash)));
    for (const jobId of jobs) {
      counts.distinct += 1;
      if (isNew(jobId)) counts.new += 1;
      else counts.known += 1;
      if (read || group.some((node) => node.jobId === jobId && node.verified)) counts.opened += 1;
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
