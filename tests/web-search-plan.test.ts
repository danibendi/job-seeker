import { describe, expect, it } from "vitest";
import {
  NO_WEB_SEARCH_EVIDENCE, countWebVacancies, knowsSearchWords, matchWebCalls, orderWebSearchPairs, pageLinkHash, samePosting, releaseWebCall, sameVacancy, searchWordsHash, settleWebSearch, vacancyIdentityHash,
  webSearchGapReason, webSearchTargets, withoutSearches, type RecordedPair, type RecordedVacancy, type WebSearchPairHistory,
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
  type Call = WebSearchEvidence["calls"][string];
  /** The first attempt's calls: words searched for, or null for one that failed without any. */
  const evidence = (calls: Array<string | null | Partial<Call>>, changes: Partial<WebSearchEvidence> = {}): WebSearchEvidence => ({
    ...NO_WEB_SEARCH_EVIDENCE,
    calls: Object.fromEntries(calls.map((call, index) => [`1:${index + 1}`, { words: typeof call === "string" ? searchWordsHash(call)! : "", plan: 1, ...(call === null ? { failed: true as const } : typeof call === "object" ? call : {}) }])),
    ...changes,
  });
  const pair = (id: string, outcome: string | null, query: string | null = null, attempt = 1): RecordedPair => ({ id, runOrder: Number(id), outcome, queryHash: query && searchWordsHash(query), attempt: outcome === null ? null : attempt, recordedAt: outcome ? new Date(Number(id)) : null });
  const settled = (pairs: RecordedPair[], seen: WebSearchEvidence, plan = 1) => { const { states, used } = settleWebSearch(pairs, matchWebCalls(pairs, seen, plan)); return [pairs.map(({ id }) => states.get(id)), used]; };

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
    expect(settled(pairs, evidence(["seen", null]))).toEqual([["blocked", "unconfirmed", "blocked"], 2]);
    // A search that failed says so with its words: it was used, and it checked nothing.
    const failed = evidence([{ words: searchWordsHash("refused")!, failed: true }]);
    expect(settled([pair("1", "blocked", "refused")], failed)).toEqual([["blocked"], 1]);
    expect(settled([pair("1", "no_results", "refused")], failed)).toEqual([["unconfirmed"], 1]);
    // A failure nobody claimed was used as well, and one from another plan cannot be claimed.
    expect(settled([pair("1", null)], evidence([null]))).toEqual([["untried"], 1]);
    expect(settled([pair("1", "blocked", "a")], evidence([{ failed: true, plan: 2 }]))).toEqual([["unconfirmed"], 1]);
  });

  it("keeps a blocked search used when it is tried again, with the same words or others, whenever the worker's report arrives", () => {
    const first = pair("1", "blocked", "same words");
    for (const again of ["same words", "other words"]) {
      const late = evidence([null, again]);
      expect(settled([pair("1", "results", again)], late)).toEqual([["checked"], 2]);
      const seen = releaseWebCall(matchWebCalls([first], late, 1), first.id);
      expect(settled([pair("1", "results", again)], seen)).toEqual([["checked"], 2]);
      // The one failure is spent: it cannot stand for another blocked search.
      expect(settled([pair("1", "blocked", "third words")], seen)).toEqual([["unconfirmed"], 2]);
    }
  });

  it("lets a search known by its words vouch for the record that corrects a blocked one", () => {
    const seen = releaseWebCall(matchWebCalls([pair("1", "blocked", "ran after all")], evidence(["ran after all"]), 1), "1");
    expect(settled([pair("1", "results", "ran after all")], seen)).toEqual([["checked"], 1]);
  });

  it("keeps what is proven, whatever is recorded or reported later", () => {
    const seen = matchWebCalls([pair("2", "results", "same words")], evidence(["same words"]), 1);
    // A pair with an earlier turn, recorded with the same words, comes too late.
    expect(settled([pair("1", "results", "same words"), pair("2", "results", "same words")], seen)).toEqual([["unconfirmed", "checked"], 1]);
  });

  it("knows the words of a search from the worker, or for a blocked one from its record", () => {
    const seen = evidence(["a", null]);
    expect(knowsSearchWords(seen, 1)).toBe(false);
    expect(knowsSearchWords(matchWebCalls([pair("1", "blocked", "refused")], seen, 1), 1)).toBe(true);
    // One the worker only counted, and another attempt that searched for nothing.
    expect(knowsSearchWords(evidence(["a"], { total: { 1: 2 } }), 1)).toBe(false);
    expect(knowsSearchWords(seen, 2)).toBe(true);
  });

  it("counts searches the worker could not say in time", () => {
    expect(settled([pair("1", "results", "a")], evidence(["a"], { total: { 1: 14, 2: 1 } }))).toEqual([["checked"], 15]);
  });
});

describe("the assistant's answer", () => {
  const clean = (text: string, ...queries: string[]) => withoutSearches(text, queries.map((query) => searchWordsHash(query)!));
  it("repeats no search, however it is written, and keeps the rest", () => {
    const query = 'site:careers.northstar-loom.example "Design Lead" OR "UX Lead" hybrid London';
    expect(clean(`Saved one role. I searched “${query.toUpperCase()}”, twice.`, query)).toBe("Saved one role. I searched …, twice.");
    expect(clean("I tried design-lead or ux lead / hybrid (London) and saved nothing.", "design lead OR ux lead hybrid London")).toBe("I tried …) and saved nothing.");
    const long = Array.from({ length: 60 }, (_, index) => `word${index}`).join(" ");
    expect(clean(`Queries: ${long}; ${long} more.`, long)).toBe("Queries: …; … more.");
    // One inside another, and two that overlap.
    expect(clean("Ran a b c d e today.", "b c d", "a b c d", "c d e")).toBe("Ran … today.");
  });

  it("leaves ordinary words that are also a short search, unless they are quoted", () => {
    expect(clean("Northstar Loom has one opening. Searched “Northstar Loom”.", "Northstar Loom")).toBe("Northstar Loom has one opening. Searched ….");
    expect(clean("Nothing new fits today. Two C++ roles were closed (see Settings → Search).", "C# roles London")).toBe("Nothing new fits today. Two C++ roles were closed (see Settings → Search).");
  });

  it("keeps no search operator and no address in any form", () => {
    expect(clean('I looked with site:careers.acme.example and -inurl:"job board" today.')).toBe("I looked with … and … today.");
    expect(clean("See [it](https://a.example/b_(c)/passed-over).")).toBe("See it.");
    expect(clean("Passed over [this one](https://a.example/2), HTTPS://A.EXAMPLE/3, <http://a.example/4>, www.a.example and careers.acme.example/jobs/17?x=1.")).toBe("Passed over this one, and.");
    expect(clean("Saved a Node.js/React role at Booking.example, and/or one more.")).toBe("Saved a Node.js/React role at Booking.example, and/or one more.");
    expect(clean("https://a.example/1")).toBe("");
    // A link on some of a search's words does not hide the search.
    expect(clean("Searched design [lead](https://a.example/jobs) london.", "design lead london")).toBe("Searched ….");
    expect(clean("Searched [design lead london](https://a.example/?q=design+lead+london).", "design lead london")).toBe("Searched ….");
    expect(clean("I searched “design lead <https://jobs.example/> london”.", "design lead london")).toBe("I searched ….");
    expect(clean("I searched design careers.acme.example/jobs?x=1 lead (www.a.example) london.", "design lead london")).toBe("I searched ….");
    expect(clean("I searched site:https://careers.acme.example design [lead](https://a.example) london.", "site:https://careers.acme.example design lead london")).toBe("I searched ….");
    expect(clean("I looked with site:https://careers.acme.example today.")).toBe("I looked with … today.");
    expect(clean("Searched site:https://www.careers.example design https://a.example/jobs lead london.", "site:https://www.careers.example design lead london")).toBe("Searched ….");
    // An operator that is part of the search, and a link that is not.
    expect(clean("Searched site:jobs.example design careers.example/jobs lead london.", "site:jobs.example design lead london")).toBe("Searched ….");
    expect(clean("Searched “design lead.” Then stopped.", "design lead")).toBe("Searched … Then stopped.");
    expect(clean("**Saved** one. Searched “**design lead**” and **ux lead london**.", "design lead", "ux lead london")).toBe("**Saved** one. Searched … and ….");
    // The marks of two emphasised passages on either side of a search are not a pair.
    expect(clean("**One match**design lead london*already saved*", "design lead london")).toBe("**One match**…*already saved*");
    expect(clean("Searched “<https://a.example/x> design lead”.", "design lead")).not.toContain("lead");
    expect(clean("Saw “Northstar”, design lead, “Orbit”.", "design lead")).toBe("Saw “Northstar”, design lead, “Orbit”.");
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
    ], context)).toEqual({ distinct: 5, opened: 4, new: 1, known: 2, skipped: { closed: 1, location: 1 }, openedSkipped: 1 });
  });

  it("goes by what was saved: a job no record mentions counts, and one saved after it was skipped is no longer skipped", () => {
    expect(countWebVacancies([], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    for (const mark of [{ linkHash: "page-new" }, { identityHash: "identity-new" }]) {
      expect(countWebVacancies([vacancy("a", { reason: "unverified", ...mark })], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    }
  });

  it("knows a vacancy by the page opened to judge it, unless that page is a list", () => {
    const opened = vacancy("copy", { identityHash: null, openedHash: "page-new", reason: "unverified" });
    expect(countWebVacancies([opened], context)).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    expect(countWebVacancies([vacancy("copy", { openedHash: "opened" }), vacancy("unread")], { ...context, saved: [] })).toMatchObject({ distinct: 2, opened: 1, skipped: { location: 2 }, openedSkipped: 1 });
    expect(countWebVacancies([opened, vacancy("other", { openedHash: "page-new" })], context)).toMatchObject({ distinct: 3, new: 1, skipped: { unverified: 1, location: 1 } });
    // Two copies judged on the same page may be two vacancies.
    expect(countWebVacancies([vacancy("a", { openedHash: "list" }), vacancy("b", { openedHash: "list" })], { saved: [], pages: new Set() }).distinct).toBe(2);
  });

  it("names the other pages of a search that was not finished", () => {
    const pages = new Set(["a", "copy", "page-new", "left over", "one more"]);
    expect(countWebVacancies([vacancy("a"), vacancy("b", { openedHash: "copy" })], { ...context, pages, unfinished: true }).undecided).toBe(2);
    expect(countWebVacancies([vacancy("a")], { ...context, pages })).not.toHaveProperty("undecided");
    // Pages the worker could only count.
    expect(countWebVacancies([vacancy("a")], { ...context, pages, unlisted: 3 }).undecided).toBe(3);
    expect(countWebVacancies([vacancy("a")], { ...context, pages, unfinished: true, unlisted: 3 }).undecided).toBe(6);
    // A job saved from a page that was not named may have been one of them.
    expect(countWebVacancies([], { ...context, unlisted: 1 })).toEqual({ distinct: 1, opened: 1, new: 1, known: 0, skipped: {} });
    expect(countWebVacancies([], { ...context, unlisted: 3 }).undecided).toBe(2);
    // One of those may also have been a skipped vacancy's, so how many of these were opened is left open.
    const skipped = [vacancy("a"), vacancy("b")];
    expect(countWebVacancies(skipped, { ...context, pages })).toMatchObject({ distinct: 3, opened: 2, openedSkipped: 1 });
    expect(countWebVacancies(skipped, { ...context, pages, unlisted: 1 })).not.toHaveProperty("openedSkipped");
    expect(countWebVacancies(skipped, context)).not.toHaveProperty("openedSkipped");
  });

  it("keeps two saved jobs apart, however alike their vacancies look", () => {
    const job = { known: true, verified: true, reason: null, identityHash: "same" };
    expect(countWebVacancies([vacancy("a", { ...job, jobId: "one" }), vacancy("a", { ...job, jobId: "two" })], { saved: [saved("one"), saved("two")], pages: new Set() })).toMatchObject({ distinct: 2, new: 2, opened: 2 });
  });

  it("tells vacancies apart by the part of a link after #, unless that is a place on the page", () => {
    const link = "https://careers.northstar-loom.example/jobs";
    expect(new Set([link, `${link}#/vacancy/100`, `${link}#/vacancy/101`, `${link}#job=7`, `${link}#4521`].map(pageLinkHash)).size).toBe(5);
    for (const same of [`${link}#apply`, `${link}/#how-to-apply`, `${link}?utm_source=board#:~:text=Design/Lead`]) expect(pageLinkHash(same)).toBe(pageLinkHash(link));
  });

  it("tells apart two links that differ only far beyond what a Watchlist ID keeps", () => {
    const long = `https://careers.northstar-loom.example/jobs?filter=${"x".repeat(1_500)}`;
    expect(pageLinkHash(`${long}&id=1`)).not.toBe(pageLinkHash(`${long}&id=2`));
    expect(pageLinkHash(`${long}&id=1&utm_source=board`)).toBe(pageLinkHash(`${long}&id=1`));
  });

  it("takes two links for one posting only when nothing but certain tracking parts tells them apart", () => {
    const posting = (query: string, title = "Design Lead") => ({ url: `https://careers.northstar-loom.example/job${query}`, company: "Northstar Loom", title });
    expect(samePosting(posting("?id=1&utm_source=board"), posting("?gh_src=x&id=1"))).toBe(true);
    expect(samePosting(posting("/#apply"), { ...posting("?utm_medium=mail", "design lead"), company: "Northstar Loom Ltd" })).toBe(true);
    for (const [left, right] of [["?ref=101", "?ref=102"], ["?source=board", ""], ["?id=1", "?id=2"], ["#/vacancy/1", "#/vacancy/2"]]) expect(samePosting(posting(left), posting(right))).toBe(false);
    expect(samePosting(posting(""), posting("", "UX Lead"))).toBe(false);
  });

  it("tells vacancies apart in any script, and never by a name it cannot read", () => {
    expect(vacancyIdentityHash("東京製作所", "デザイナー", "東京")).not.toBe(vacancyIdentityHash("大阪製作所", "営業", "東京"));
    expect(vacancyIdentityHash("Northstar Loom", "Design Lead", "Hybrid - London")).not.toBe(vacancyIdentityHash("Northstar Loom", "Design Lead", "Hybrid - Leeds"));
    expect(vacancyIdentityHash("Northstar Loom Ltd", "Design Lead", "London, UK")).toBe(vacancyIdentityHash("Northstar Loom", "design lead", "London"));
    expect(vacancyIdentityHash("…", "Design Lead")).toBeNull();
    expect(countWebVacancies([vacancy("a", { identityHash: null }), vacancy("b", { identityHash: null })], { saved: [], pages: new Set() }).distinct).toBe(2);
    expect(sameVacancy({ company: "Northstar Loom", title: "C# Developer" }, { company: "Northstar Loom", title: "C++ Developer" })).toBe(false);
    expect(sameVacancy({ company: "!", title: "?" }, { company: "!", title: "?" })).toBe(false);
  });
});
