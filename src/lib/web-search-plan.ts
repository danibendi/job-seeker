import { createHash } from "node:crypto";
import { makeDedupeKey } from "./format";
import type { EffectiveSearchPolicy } from "./settings";
import { assistantRoleId } from "./watchlist-sources";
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

/** An earlier search under the same preferences: each pair's final state and when it was recorded, by position. */
export type WebSearchHistory = { finishedAt: Date; pairs: Array<{ pairIndex: number; state: string | null; recordedAt: Date | null }> };

/**
 * The order to work in: pairs the last search left unfinished first, the least
 * recently attempted of them leading, then the others by how long ago they
 * were checked. `history` is newest first. Only the first `limit` are planned.
 */
export function orderWebSearchPairs(count: number, history: readonly WebSearchHistory[], limit: number) {
  const latest = (pairIndex: number, states: readonly string[]) => Math.max(0, ...history.flatMap((run) => run.pairs
    .filter((pair) => pair.pairIndex === pairIndex && pair.state !== null && states.includes(pair.state))
    .map((pair) => (pair.recordedAt ?? run.finishedAt).getTime())));
  const last = history[0];
  const ranked = Array.from({ length: count }, (_, pairIndex) => {
    const missed = last !== undefined && !last.pairs.some((pair) => pair.pairIndex === pairIndex && pair.state === "checked");
    return { pairIndex, missed, at: latest(pairIndex, missed ? ["checked", "blocked", "unconfirmed"] : ["checked"]) };
  }).sort((left, right) => Number(right.missed) - Number(left.missed) || left.at - right.at || left.pairIndex - right.pairIndex);
  return ranked.map(({ pairIndex, missed }, runOrder) => ({ pairIndex, missed, runOrder, planned: runOrder < limit }));
}

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A search's words without case, spacing or punctuation: both reports of one search give the same hash. */
export function searchWordsHash(query: string) {
  const words = query.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return words ? sha256(`query:${words}`) : null;
}

/** A page's address without tracking parts, so the two reports of one page give the same hash. */
export function pageLinkHash(link: string) {
  return sha256(`page:${assistantRoleId(link.trim()) ?? link.trim()}`);
}

export function vacancyIdentityHash(company: string, title: string, place?: string | null) {
  return sha256(`vacancy:${makeDedupeKey(company, title, place)}`);
}

export const NO_WEB_SEARCH_EVIDENCE: WebSearchEvidence = { searches: {}, pages: [], failed: {} };

export function failedWebCalls(evidence: WebSearchEvidence) {
  return Object.values(evidence.failed).reduce((sum, count) => sum + count, 0);
}

type RecordedPair = { id: string; runOrder: number; outcome: string | null; queryHash: string | null };

/**
 * What can be said about each pair. A search counts only when the assistant
 * recorded it and the worker saw that same search happen. A blocked search may
 * leave no words behind, so it also counts when the worker saw a web call fail
 * that no other blocked pair already accounts for.
 */
export function webSearchPairStates(pairs: readonly RecordedPair[], evidence: WebSearchEvidence): Map<string, WebSearchPairState> {
  const seen = new Set(Object.values(evidence.searches));
  let failures = failedWebCalls(evidence);
  const states = new Map<string, WebSearchPairState>();
  for (const pair of [...pairs].sort((left, right) => left.runOrder - right.runOrder)) {
    const proven = pair.queryHash !== null && seen.has(pair.queryHash);
    if (pair.outcome === null) states.set(pair.id, "untried");
    else if (pair.outcome !== "blocked") states.set(pair.id, proven ? "checked" : "unconfirmed");
    else if (proven) states.set(pair.id, "blocked");
    else states.set(pair.id, failures-- > 0 ? "blocked" : "unconfirmed");
  }
  return states;
}

/** Live searches used so far in every attempt: the ones the worker saw, and blocked ones that left no words. */
export function webSearchesUsed(pairs: readonly RecordedPair[], evidence: WebSearchEvidence) {
  const seen = new Set(Object.values(evidence.searches));
  const states = webSearchPairStates(pairs, evidence);
  const silent = pairs.filter((pair) => states.get(pair.id) === "blocked" && !(pair.queryHash && seen.has(pair.queryHash))).length;
  return Object.keys(evidence.searches).length + silent;
}

export type RecordedVacancy = {
  linkHash: string;
  identityHash: string;
  openedHash: string | null;
  known: boolean;
  verified: boolean;
  jobId: string | null;
  reason: string | null;
};

/**
 * Each vacancy once, however many searches returned it: new when this search
 * saved it, already known when it was in Jobs or a Watchlist site brought it,
 * otherwise skipped with the first reason given. `createdJobIds` are the jobs
 * this search verifiably saved; one that no record mentions still counts.
 */
export function countWebVacancies(records: readonly RecordedVacancy[], context: { createdJobIds: ReadonlySet<string>; watchlistJobIds: ReadonlySet<string>; pages: ReadonlySet<string> }): WebSearchReport["vacancies"] {
  const parent = records.map((_, index) => index);
  const root = (index: number): number => parent[index] === index ? index : (parent[index] = root(parent[index]));
  const owner = new Map<string, number>();
  records.forEach((record, index) => {
    for (const key of [`l:${record.linkHash}`, `i:${record.identityHash}`, ...(record.jobId ? [`j:${record.jobId}`] : [])]) {
      const first = owner.get(key);
      if (first === undefined) owner.set(key, index);
      else parent[Math.max(root(first), root(index))] = Math.min(root(first), root(index));
    }
  });
  const groups = new Map<number, RecordedVacancy[]>();
  records.forEach((record, index) => groups.set(root(index), [...(groups.get(root(index)) ?? []), record]));

  const isNew = (jobId: string | null) => jobId !== null && context.createdJobIds.has(jobId) && !context.watchlistJobIds.has(jobId);
  const counts: WebSearchReport["vacancies"] = { distinct: groups.size, opened: 0, new: 0, known: 0, skipped: {} };
  for (const group of groups.values()) {
    if (group.some((record) => record.verified || context.pages.has(record.linkHash) || (record.openedHash !== null && context.pages.has(record.openedHash)))) counts.opened += 1;
    if (group.some((record) => isNew(record.jobId))) counts.new += 1;
    else if (group.some((record) => record.known)) counts.known += 1;
    else {
      const reason = (group[0].reason ?? "other") as SkipReason;
      counts.skipped[reason] = (counts.skipped[reason] ?? 0) + 1;
    }
  }
  const recorded = new Set(records.flatMap((record) => record.jobId ? [record.jobId] : []));
  const unrecorded = [...context.createdJobIds].filter((jobId) => isNew(jobId) && !recorded.has(jobId)).length;
  counts.distinct += unrecorded;
  counts.opened += unrecorded;
  counts.new += unrecorded;
  return counts;
}

/** Why pairs are left over, the most useful reason first; null when every pair was checked. */
export function webSearchGapReason(input: {
  states: readonly WebSearchPairState[];
  /** Pairs left out by the limit on searches. */
  leftOut: number;
  used: number;
  limit: number;
  stopReason: WebSearchGapReason | null;
  unreadable: boolean;
}): WebSearchGapReason | null {
  const count = (state: WebSearchPairState) => input.states.filter((value) => value === state).length;
  if (count("checked") === input.states.length) return null;
  if (input.unreadable) return "unreported";
  if (input.stopReason) return input.stopReason;
  if (input.used >= input.limit || (input.leftOut > 0 && count("untried") <= input.leftOut)) return "search_limit";
  if (count("blocked")) return "blocked";
  if (count("unconfirmed")) return "unconfirmed";
  return "stopped_early";
}
