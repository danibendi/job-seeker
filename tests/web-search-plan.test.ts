import { describe, expect, it } from "vitest";
import {
  countWebVacancies, orderWebSearchPairs, pageLinkHash, searchWordsHash, webSearchGapReason, webSearchPairStates, webSearchTargets, webSearchesUsed,
  type RecordedVacancy, type WebSearchHistory,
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

  const run = (day: number, states: Array<string | null>, minutes: Array<number | null> = []): WebSearchHistory => ({
    finishedAt: new Date(Date.UTC(2026, 10, day, 9, 30)),
    pairs: states.map((state, pairIndex) => ({ pairIndex, state, recordedAt: state === "untried" ? null : new Date(Date.UTC(2026, 10, day, 9, minutes[pairIndex] ?? pairIndex)) })),
  });

  it("starts with what the last search left, the least recently attempted first, then the oldest checks", () => {
    expect(orderWebSearchPairs(4, [], 12).map(({ pairIndex, missed }) => [pairIndex, missed])).toEqual([[0, false], [1, false], [2, false], [3, false]]);
    // The third was blocked today, the fourth not tried since yesterday, the second checked before the first.
    const order = orderWebSearchPairs(4, [run(11, ["checked", "checked", "blocked", "untried"], [5, 2, 6]), run(10, ["checked", "checked", "checked", "checked"])], 12);
    expect(order.map(({ pairIndex, missed }) => [pairIndex, missed])).toEqual([[3, true], [2, true], [1, false], [0, false]]);
  });

  it("gets through more pairs than one search may use, over several searches", () => {
    const first = orderWebSearchPairs(16, [], 12);
    expect(first.filter(({ planned }) => !planned).map(({ pairIndex }) => pairIndex)).toEqual([12, 13, 14, 15]);
    const history = run(10, Array.from({ length: 16 }, (_, index) => index < 12 ? "checked" : "untried"));
    const second = orderWebSearchPairs(16, [history], 12);
    expect(second.slice(0, 5).map(({ pairIndex, missed }) => [pairIndex, missed])).toEqual([[12, true], [13, true], [14, true], [15, true], [0, false]]);
    expect(second.filter(({ planned }) => !planned).map(({ pairIndex }) => pairIndex)).toEqual([8, 9, 10, 11]);
  });
});

describe("proof that a search happened", () => {
  const evidence = (queries: string[], failed = 0): WebSearchEvidence => ({ searches: Object.fromEntries(queries.map((query, index) => [`1:${index + 1}`, searchWordsHash(query)!])), pages: [], failed: { 1: failed } });
  const pair = (id: string, outcome: string | null, query: string | null = null) => ({ id, runOrder: Number(id), outcome, queryHash: query && searchWordsHash(query) });

  it("matches the same words however they are written, and nothing else", () => {
    expect(searchWordsHash("“Design Ops Lead”  hybrid, London")).toBe(searchWordsHash("design ops lead hybrid london"));
    expect(searchWordsHash("design ops lead hybrid london")).not.toBe(searchWordsHash("design ops lead remote london"));
    expect(searchWordsHash(" … ")).toBeNull();
    expect(pageLinkHash("https://careers.northstar-loom.example/jobs/7?utm_source=x")).toBe(pageLinkHash("https://careers.northstar-loom.example/jobs/7"));
  });

  it("counts a pair only when the worker saw the search the assistant recorded", () => {
    const pairs = [pair("1", "results", "a b"), pair("2", "no_results", "c d"), pair("3", "results", "never searched"), pair("4", null)];
    expect([...webSearchPairStates(pairs, evidence(["A B", "c-d", "extra words"])).values()]).toEqual(["checked", "checked", "unconfirmed", "untried"]);
    expect(webSearchesUsed(pairs, evidence(["A B", "c-d", "extra words"]))).toBe(3);
  });

  it("accepts a blocked search only for a web call that failed, one each, and counts it as used", () => {
    const pairs = [pair("1", "blocked", "a"), pair("2", "blocked", "b"), pair("3", "blocked", "seen")];
    expect([...webSearchPairStates(pairs, evidence(["seen"], 1)).values()]).toEqual(["blocked", "unconfirmed", "blocked"]);
    expect(webSearchesUsed(pairs, evidence(["seen"], 1))).toBe(2);
  });
});

describe("the reason for a gap", () => {
  const reason = (changes: Partial<Parameters<typeof webSearchGapReason>[0]>) => webSearchGapReason({ states: ["checked", "untried"], leftOut: 0, used: 1, limit: 12, stopReason: null, unreadable: false, ...changes });
  it("names what stopped the search, and nothing when every pair was checked", () => {
    expect(reason({ states: ["checked", "checked"], stopReason: "time_limit" })).toBeNull();
    expect(reason({ stopReason: "time_limit" })).toBe("time_limit");
    expect(reason({ used: 12 })).toBe("search_limit");
    expect(reason({ leftOut: 1 })).toBe("search_limit");
    expect(reason({ states: ["checked", "blocked"] })).toBe("blocked");
    expect(reason({ states: ["checked", "unconfirmed"] })).toBe("unconfirmed");
    expect(reason({ states: ["unconfirmed", "unconfirmed"], unreadable: true })).toBe("unreported");
    expect(reason({})).toBe("stopped_early");
  });
});

describe("counting vacancies", () => {
  const vacancy = (link: string, changes: Partial<RecordedVacancy> = {}): RecordedVacancy => ({ linkHash: link, identityHash: `identity-${link}`, openedHash: null, known: false, verified: false, jobId: null, reason: "location", ...changes });
  const context = { createdJobIds: new Set(["new", "site"]), watchlistJobIds: new Set(["site"]), pages: new Set(["opened"]) };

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

  it("counts a job this search saved even when no record mentions it", () => {
    expect(countWebVacancies([], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
  });
});
