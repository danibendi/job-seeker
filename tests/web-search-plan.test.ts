import { describe, expect, it } from "vitest";
import {
  NO_WEB_SEARCH_EVIDENCE, countWebVacancies, keepBlockedUse, orderWebSearchPairs, pageLinkHash, sameVacancy, searchWordsHash, settleWebSearch, vacancyIdentityHash,
  webSearchGapReason, webSearchTargets, type RecordedPair, type RecordedVacancy, type WebSearchPairHistory,
} from "../src/lib/web-search-plan";
import type { WebSearchEvidence } from "../src/lib/web-search-report";

type Policy = Parameters<typeof webSearchTargets>[0];
const place = (city: string, countryCode = "GB") => ({ city, countryCode, radiusKm: 40 });
const policy = (changes: { roles?: string[]; office?: Partial<Policy["office"]>; remote?: Partial<Policy["remote"]> } = {}) => ({
  roles: { targets: changes.roles ?? ["Design Ops Lead", "Service Designer"] },
  office: { locations: [place("London")], workModes: ["hybrid"], ...changes.office },
  remote: { enabled: true, searchLocations: [place("London")], ...changes.remote },
}) as unknown as Policy;

describe("the plan", () => {
  it("pairs each role with each office place, its work modes together, and each remote place", () => {
    const { targets, skipped } = webSearchTargets(policy({ office: { workModes: ["onsite", "hybrid"] } }));
    expect(skipped).toBeNull();
    expect(targets.map(({ role, city, mode, workModes }) => [role, city, mode, workModes])).toEqual([
      ["Design Ops Lead", "London", "office", ["onsite", "hybrid"]],
      ["Service Designer", "London", "office", ["onsite", "hybrid"]],
      ["Design Ops Lead", "London", "remote", []],
      ["Service Designer", "London", "remote", []],
    ]);
    expect(webSearchTargets(policy({ remote: { enabled: false } })).targets).toHaveLength(2);
    expect(webSearchTargets(policy({ office: { workModes: [] } })).targets.map(({ mode }) => mode)).toEqual(["remote", "remote"]);
  });

  it("says why there is nothing to search for", () => {
    expect(webSearchTargets(policy({ roles: [] })).skipped).toBe("no_roles");
    expect(webSearchTargets(policy({ office: { locations: [] }, remote: { searchLocations: [] } })).skipped).toBe("no_locations");
    expect(webSearchTargets(policy({ office: { workModes: [] }, remote: { enabled: false } })).skipped).toBe("no_locations");
  });

  const at = (minute: number) => new Date(Date.UTC(2026, 10, 11, 9, minute));
  const before = (pairIndex: number, missed: boolean, checked: number | null, attempted: number | null): WebSearchPairHistory => ({ pairIndex, missed, checkedAt: checked === null ? null : at(checked), attemptedAt: attempted === null ? null : at(attempted) });

  it("starts with what the last search left, the least recently attempted first, then the oldest checks", () => {
    expect(orderWebSearchPairs(4, []).map(({ pairIndex, missed }) => [pairIndex, missed])).toEqual([[0, false], [1, false], [2, false], [3, false]]);
    // The third was blocked today, the fourth not tried since yesterday, the second checked before the first.
    const order = orderWebSearchPairs(4, [before(0, false, 15, 15), before(1, false, 12, 12), before(2, true, 2, 16), before(3, true, 3, 3)]);
    expect(order.map(({ pairIndex, missed, runOrder }) => [pairIndex, missed, runOrder])).toEqual([[3, true, 0], [2, true, 1], [1, false, 2], [0, false, 3]]);
  });

  it("gets through more pairs than one search may use, over several searches", () => {
    const second = orderWebSearchPairs(16, Array.from({ length: 16 }, (_, index) => index < 12 ? before(index, false, index, index) : before(index, true, null, null)));
    expect(second.slice(0, 5).map(({ pairIndex, missed }) => [pairIndex, missed])).toEqual([[12, true], [13, true], [14, true], [15, true], [0, false]]);
  });
});

describe("proof that a search happened", () => {
  const evidence = (queries: string[], changes: Partial<WebSearchEvidence> = {}): WebSearchEvidence => ({ ...NO_WEB_SEARCH_EVIDENCE, searches: Object.fromEntries(queries.map((query, index) => [`1:${index + 1}`, { words: searchWordsHash(query)!, plan: 1 }])), ...changes });
  const pair = (id: string, outcome: string | null, query: string | null = null, attempt = 1): RecordedPair => ({ id, runOrder: Number(id), outcome, queryHash: query && searchWordsHash(query), attempt: outcome === null ? null : attempt, recordedAt: outcome ? new Date(Number(id)) : null });
  const settled = (pairs: RecordedPair[], seen: WebSearchEvidence, plan = 1) => { const { states, used } = settleWebSearch(pairs, seen, plan); return [pairs.map(({ id }) => states.get(id)), used]; };

  it("matches the same words however they are written, and nothing else", () => {
    expect(searchWordsHash("“Design Ops Lead”  hybrid, London")).toBe(searchWordsHash("design ops lead hybrid london"));
    expect(searchWordsHash("design ops lead hybrid london")).not.toBe(searchWordsHash("design ops lead remote london"));
    expect(searchWordsHash("C++ Developer London")).not.toBe(searchWordsHash("C# Developer London"));
    expect(searchWordsHash(" … ")).toBeNull();
    expect(pageLinkHash("https://careers.northstar-loom.example/jobs/7?utm_source=x")).toBe(pageLinkHash("https://careers.northstar-loom.example/jobs/7"));
  });

  it("counts a pair only when the worker saw the search the assistant recorded", () => {
    const pairs = [pair("1", "results", "a b"), pair("2", "no_results", "c d"), pair("3", "results", "never searched"), pair("4", null)];
    expect(settled(pairs, evidence(["A B", "c-d", "extra words"]))).toEqual([["checked", "checked", "unconfirmed", "untried"], 3]);
  });

  it("lets one live search vouch for one pair, and two for two that read the same", () => {
    const pairs = [pair("1", "results", "same words"), pair("2", "results", "same words")];
    expect(settled(pairs, evidence(["same words"]))).toEqual([["checked", "unconfirmed"], 1]);
    expect(settled(pairs, evidence(["same words", "Same words"]))).toEqual([["checked", "checked"], 2]);
  });

  it("takes proof only from the attempt and the plan a pair was recorded in", () => {
    expect(settled([pair("1", "no_results", "words", 2)], evidence(["words"]))).toEqual([["unconfirmed"], 1]);
    expect(settled([pair("1", "no_results", "words")], evidence(["words"]), 2)).toEqual([["unconfirmed"], 1]);
  });

  it("accepts a blocked search only for a web call that failed, one each, and counts it as used", () => {
    const pairs = [pair("1", "blocked", "a"), pair("2", "blocked", "b"), pair("3", "blocked", "seen")];
    expect(settled(pairs, evidence(["seen"], { failed: { 1: 1 } }))).toEqual([["blocked", "unconfirmed", "blocked"], 2]);
    // A search that failed says so with its words: it was used, and it checked nothing.
    const failed = evidence([], { searches: { "1:1": { words: searchWordsHash("refused")!, plan: 1, failed: true } } });
    expect(settled([pair("1", "blocked", "refused")], failed)).toEqual([["blocked"], 1]);
    expect(settled([pair("1", "no_results", "refused")], failed)).toEqual([["unconfirmed"], 1]);
  });

  it("does not give a blocked search back when it is tried again", () => {
    const first = pair("1", "blocked", "a");
    const seen = keepBlockedUse(evidence(["b"], { failed: { 1: 1 } }), [first]);
    expect(settled([pair("1", "results", "b")], seen)).toEqual([["checked"], 2]);
    expect(settled([pair("1", "blocked", "c")], seen)).toEqual([["unconfirmed"], 2]);
  });

  it("counts searches the worker could not say in time", () => {
    expect(settled([pair("1", "results", "a")], evidence(["a"], { total: { 1: 14, 2: 1 } }))).toEqual([["checked"], 15]);
  });
});

describe("the reason for a gap", () => {
  const reason = (changes: Partial<Parameters<typeof webSearchGapReason>[0]>) => webSearchGapReason({ states: ["checked", "untried"], used: 1, limit: 12, stopReason: null, unreadable: false, ...changes });
  it("names what stopped the search, and nothing when every pair was checked", () => {
    expect(reason({ states: ["checked", "checked"], stopReason: "time_limit" })).toBeNull();
    expect(reason({ stopReason: "time_limit" })).toBe("time_limit");
    expect(reason({ used: 12 })).toBe("search_limit");
    // Nothing was left out by the limit when every pair had its search.
    expect(reason({ states: ["checked", "blocked"], used: 12 })).toBe("blocked");
    expect(reason({ states: ["checked", "unconfirmed"] })).toBe("unconfirmed");
    expect(reason({ states: ["unconfirmed", "unconfirmed"], unreadable: true })).toBe("unreported");
    expect(reason({})).toBe("stopped_early");
  });
});

describe("counting vacancies", () => {
  const vacancy = (link: string, changes: Partial<RecordedVacancy> = {}): RecordedVacancy => ({ linkHash: link, identityHash: `identity-${link}`, openedHash: null, known: false, verified: false, jobId: null, reason: "location", ...changes });
  const saved = (jobId: string, watchlist = false) => ({ jobId, linkHash: `page-${jobId}`, identityHash: `identity-${jobId}`, watchlist });
  const context = { saved: [saved("new"), saved("site", true)], pages: new Set(["opened"]) };

  it("counts each vacancy once, however many searches returned it", () => {
    const job = { known: true, verified: true, reason: null };
    expect(countWebVacancies([
      vacancy("a", { ...job, jobId: "new" }), vacancy("b", { ...job, jobId: "new" }),
      vacancy("c", { ...job, jobId: "site" }), vacancy("d", { ...job, jobId: "old" }),
      vacancy("opened", { reason: "closed" }), vacancy("opened"),
      // One posting on two sites: the same employer, title and place.
      vacancy("e", { identityHash: "same" }), vacancy("f", { identityHash: "same", reason: "fit" }),
    ], context)).toEqual({ distinct: 5, opened: 4, new: 1, known: 2, skipped: { closed: 1, location: 1 } });
  });

  it("goes by what was saved: a job no record mentions counts, and one saved after it was skipped is no longer skipped", () => {
    expect(countWebVacancies([], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    for (const mark of [{ linkHash: "page-new" }, { identityHash: "identity-new" }]) {
      expect(countWebVacancies([vacancy("a", { reason: "unverified", ...mark })], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    }
  });

  it("keeps two saved jobs apart, however alike their vacancies look", () => {
    const job = { known: true, verified: true, reason: null, identityHash: "same" };
    expect(countWebVacancies([vacancy("a", { ...job, jobId: "one" }), vacancy("a", { ...job, jobId: "two" })], { saved: [saved("one"), saved("two")], pages: new Set() })).toMatchObject({ distinct: 2, new: 2, opened: 2 });
  });

  it("tells vacancies apart in any script, and never by a name it cannot read", () => {
    expect(vacancyIdentityHash("東京製作所", "デザイナー", "東京")).not.toBe(vacancyIdentityHash("大阪製作所", "営業", "東京"));
    expect(vacancyIdentityHash("Northstar Loom Ltd", "Design Lead", "London, UK")).toBe(vacancyIdentityHash("Northstar Loom", "design lead", "London"));
    expect(vacancyIdentityHash("…", "Design Lead")).toBeNull();
    expect(countWebVacancies([vacancy("a", { identityHash: null }), vacancy("b", { identityHash: null })], { saved: [], pages: new Set() }).distinct).toBe(2);
    expect(sameVacancy({ company: "Northstar Loom", title: "C# Developer" }, { company: "Northstar Loom", title: "C++ Developer" })).toBe(false);
    expect(sameVacancy({ company: "!", title: "?" }, { company: "!", title: "?" })).toBe(false);
  });
});
