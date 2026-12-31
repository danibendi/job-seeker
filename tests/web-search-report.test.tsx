import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WebSearchReportBody } from "../src/components/web-search-report";
import { NO_EVALUATIONS, formatSearchWhen, missedWhen, searchOutcome, type SearchRowTask } from "../src/lib/search-history";
import type { WebSearchLater, WebSearchPairState, WebSearchReport } from "../src/lib/web-search-report";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const now = new Date("2026-11-29T15:00:00Z");
const task = (overrides: Partial<SearchRowTask> = {}): SearchRowTask => ({
  id: "11111111-1111-4111-8111-111111111111", status: "succeeded", createdAt: new Date("2026-11-29T09:00:00Z"), leaseExpiresAt: null, result: {}, ...overrides,
});
const PAIRS = [["Design Ops Lead", "office"], ["Service Designer", "office"], ["Design Ops Lead", "remote"], ["Service Designer", "remote"]] as const;
const report = (states: WebSearchPairState[], overrides: Partial<WebSearchReport> = {}): WebSearchReport => ({
  version: 1, skipped: null, limit: 12, searches: states.filter((state) => state !== "untried").length, reason: null, known: true, previousRunAt: null,
  pairs: states.map((state, index) => ({ role: PAIRS[index % 4][0], city: "London", countryCode: "GB", mode: PAIRS[index % 4][1], workModes: PAIRS[index % 4][1] === "office" ? ["hybrid"] : [], state, missed: false })),
  vacancies: { distinct: 9, opened: 7, new: 1, known: 3, skipped: { location: 3, closed: 1, unverified: 1 }, openedSkipped: 3 }, ...overrides,
});
const all: WebSearchPairState[] = ["checked", "checked", "checked", "checked"];
const half: WebSearchPairState[] = ["checked", "checked", "untried", "untried"];
/** The label and the lines under it, as the row shows them. */
const row = (web: WebSearchReport, overrides: Partial<SearchRowTask> = {}, evaluations = NO_EVALUATIONS, later: WebSearchLater = null) => {
  const outcome = searchOutcome(task(overrides), evaluations, null, now, null, web, later);
  return [outcome.kind, outcome.label, ...outcome.notes];
};
const partial = { result: { web_search_coverage: { complete: false } } };

describe("a search row with a web search report", () => {
  it("counts the searches done and says what they found, or what cut them short", () => {
    expect(row(report(all))).toEqual(["done", "Done · 4 of 4 web searches", "1 new web match"]);
    expect(row(report(all, { vacancies: { ...report(all).vacancies, new: 0 } }))).toEqual(["done", "Done · 4 of 4 web searches", "No matches in this sample"]);
    expect(row(report(half, { reason: "time_limit" }), partial)).toEqual(["partly", "Partly done · 2 of 4 web searches", "Time limit reached", "1 new web match"]);
    expect(row(report(half, { reason: "time_limit", vacancies: { ...report(half).vacancies, new: 0 } }), partial)).toEqual(["partly", "Partly done · 2 of 4 web searches", "Time limit reached"]);
    expect(row(report(["checked", "checked", "checked", "blocked"], { reason: "blocked" }), partial)).toEqual(["partly", "Partly done · 3 of 4 web searches", "1 search blocked", "1 new web match"]);
    expect(row(report(half, { reason: "search_limit" }), partial)).toEqual(["partly", "Partly done · 2 of 4 web searches", "12-search limit reached", "1 new web match"]);
    // Each live search is one page of the operator's page limit, so a lower one stops it first.
    expect(row(report(half, { reason: "search_limit", limit: 2 }), partial)[2]).toBe("Page limit reached");
  });

  it("says that later searches checked what this one left, once they checked all of it", () => {
    const since = (...gaps: number[]) => new Map(gaps.map((gap) => [gap, { taskId: "later", askedAt: now, older: false }]));
    const cut = report(half, { reason: "time_limit" });
    expect(row(cut, partial, NO_EVALUATIONS, since(2, 3))).toEqual(["partly", "Partly done · 2 of 4 web searches", "Time limit reached", "The 2 missed were checked later", "1 new web match"]);
    expect(row(cut, partial, NO_EVALUATIONS, since(2))).toEqual(row(cut, partial));
    expect(row(cut, partial, NO_EVALUATIONS, since())).toEqual(row(cut, partial));
    expect(row(report(["checked", "checked", "checked", "blocked"], { reason: "blocked" }), partial, NO_EVALUATIONS, since(3))).toEqual(["partly", "Partly done · 3 of 4 web searches", "1 search blocked", "The one missed was checked later", "1 new web match"]);
    expect(row(report(half, { reason: "stopped_early" }), { status: "failed", result: null }, NO_EVALUATIONS, since(2, 3))).toEqual(["failed", "Didn’t finish · 2 of 4 web searches", "The 2 missed were checked later", "1 new web match"]);
    // Nothing was missed, or nobody can tell.
    expect(row(report(all), {}, NO_EVALUATIONS, since())).toEqual(row(report(all)));
    expect(row(report(half, { known: false, reason: "unreported" }), partial, NO_EVALUATIONS, since(2, 3)).join()).not.toContain("missed");
  });

  it("keeps what LinkedIn adds, and says when only the end was cut", () => {
    expect(row(report(all), {}, { total: 14, active: 8, succeeded: 6 })).toEqual(["checking", "Checking roles · 6 of 14", "4 of 4 web searches done", "1 new web match"]);
    expect(row(report(all), {}, { total: 14, active: 0, succeeded: 12 })).toEqual(["done", "Done · 4 of 4 web searches", "1 new web match", "12 of 14 roles checked"]);
    expect(row(report(all), { result: { status: "partial", linkedin_continuation: { resume: true } } })).toEqual(["partly", "Partly done · 4 of 4 web searches", "1 new web match", "LinkedIn continues next search"]);
    expect(row(report(all), { result: { status: "partial", stopped: "time_limit" } })).toEqual(["partly", "Partly done · 4 of 4 web searches", "Time limit reached", "1 new web match"]);
  });

  it("tells what came from Watchlist sites apart from what the web gave", () => {
    const both = (states: WebSearchPairState[], overrides: Partial<WebSearchReport> = {}) => report(states, { watchlistNew: 1, ...overrides });
    expect(row(both(all))).toEqual(["done", "Done · 4 of 4 web searches", "1 new web match", "1 new Watchlist match"]);
    expect(row(both(all, { watchlistNew: 2, vacancies: { ...report(all).vacancies, new: 0 } })).slice(2)).toEqual(["No matches in this sample", "2 new Watchlist matches"]);
    expect(row(both(half, { reason: "time_limit", vacancies: { ...report(half).vacancies, new: 0 } }), partial).slice(2)).toEqual(["Time limit reached", "1 new Watchlist match"]);
    expect(row(both(half, { reason: "stopped_early" }), { status: "failed", result: null }).slice(2)).toEqual(["1 new web match", "1 new Watchlist match"]);
    expect(row(both(half, { known: false }), { status: "failed", result: null }).slice(2)).toEqual(["Web search progress unknown", "1 new Watchlist match"]);
    expect(row(both([], { skipped: "no_roles" }), { result: { watchlist_coverage: { due: 1, saved: 1 } } })).toEqual(["done", "Done", "Web search skipped: no target roles set", "1 new Watchlist match"]);
    // Saved by an earlier attempt, whose retry found nothing left to search for and read no site.
    expect(row(both([], { skipped: "no_roles" }))).toEqual(["done", "Done", "Web search skipped: no target roles set", "1 new Watchlist match"]);
  });

  it("explains a search that failed, was cancelled or had nothing to search for", () => {
    expect(row(report(half, { reason: "stopped_early" }), { status: "failed", result: null })).toEqual(["failed", "Didn’t finish · 2 of 4 web searches", "1 new web match"]);
    expect(row(report(half, { known: false }), { status: "failed", result: null })).toEqual(["failed", "Didn’t finish", "Web search progress unknown"]);
    expect(row(report(half, { reason: "stopped_early" }), { status: "cancelled", result: null })).toEqual(["cancelled", "Cancelled · 2 of 4 web searches", "1 new web match"]);
    const skipped = report([], { skipped: "no_roles" });
    expect(row(skipped)).toEqual(["skipped", "Web search skipped", "No target roles set"]);
    expect(row(skipped, { result: { watchlist_coverage: { due: 1 } } })).toEqual(["done", "Done", "Web search skipped: no target roles set"]);
    // With no site due, a Watchlist role left from an earlier check was still decided.
    expect(row(skipped, { result: { watchlist_coverage: { due: 0, saved: 0, not_fit: 2 } } })).toEqual(["done", "Done", "Web search skipped: no target roles set"]);
    expect(row(skipped, { result: { watchlist_coverage: { due: 0, saved: 0, not_fit: 0 } } })[0]).toBe("skipped");
    // A queued retry has not ended, whatever its earlier attempt reported.
    expect(row(report(half), { status: "queued", result: null })).toEqual(["waiting", "Waiting"]);
  });
});

describe("the report", () => {
  const text = (web: WebSearchReport, when = "yesterday", later: WebSearchLater = null) => renderToStaticMarkup(<WebSearchReportBody report={web} missedWhen={when} assistantLabel="Orbit" later={later} rowTitle={(askedAt) => formatSearchWhen(askedAt, now, "Europe/London")} />).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

  it("lists each pair under what happened to it, then every vacancy once", () => {
    const html = text(report(half, { reason: "time_limit" }));
    expect(html).toContain("|Checked|Design Ops Lead|London · Hybrid|Service Designer|London · Hybrid|Not tried · first next time|Design Ops Lead|London · Remote|");
    expect(html).toContain("|9 distinct vacancies|New matches|1|Already known|3|Skipped|5|Outside your area|3|Closed|1|Couldn’t verify|1|Orbit opened 7 of the 9 vacancies, including 3 of the 5 it skipped.|Orbit checks the first 5 distinct vacancies each search returns. It can still miss openings.|");
  });

  it("shows the three totals also at zero, but no empty reason, and what went first after a gap", () => {
    const web = report(all, { vacancies: { distinct: 1, opened: 0, new: 0, known: 0, skipped: { role: 1 } } });
    web.pairs[2].missed = true;
    const html = text(web);
    expect(html).toContain("|Checked first · missed yesterday|Design Ops Lead|London · Remote|Checked next|");
    expect(html).toContain("|1 distinct vacancy|New matches|0|Already known|0|Skipped|1|Different kind of role|1|Orbit did not open the vacancy.|Orbit checks");
    expect(text(report(all, { vacancies: { distinct: 2, opened: 2, new: 2, known: 0, skipped: {} } }))).toContain("|2 distinct vacancies|New matches|2|Already known|0|Skipped|0|Orbit opened both vacancies.|Orbit checks");
    expect(text(report(all, { vacancies: { distinct: 0, opened: 0, new: 0, known: 0, skipped: {} } }))).toContain("|0 distinct vacancies|New matches|0|Already known|0|Skipped|0|Orbit checks");
  });

  it("says how many vacancies were opened, and gives no reason for the others", () => {
    const opened = (distinct: number, count: number, skipped: WebSearchReport["vacancies"]["skipped"] = { role: distinct }) => /\|Orbit (?:opened|did not open)[^|]*/.exec(text(report(all, { vacancies: { distinct, opened: count, new: 0, known: 0, skipped, openedSkipped: count } })))?.[0];
    expect([opened(1, 1), opened(2, 2), opened(3, 3)]).toEqual(["|Orbit opened the vacancy.", "|Orbit opened both vacancies.", "|Orbit opened all 3 vacancies."]);
    expect([opened(3, 1), opened(3, 0), opened(1, 0)]).toEqual(["|Orbit opened 1 of the 3 vacancies.", "|Orbit opened none of the 3 vacancies.", "|Orbit did not open the vacancy."]);
    // An employer's page that did not load leaves a vacancy unopened and unverified: its search result was not enough.
    expect([opened(1, 0, { unverified: 1 }), opened(4, 2, { role: 3, unverified: 1 })]).toEqual(["|Orbit did not open the vacancy.", "|Orbit opened 2 of the 4 vacancies."]);
  });

  it("says how many of the skipped vacancies were opened, when that is known and says more than the total", () => {
    const opened = (count: number, skipped: number, openedSkipped?: number) => /\|Orbit opened[^|]*/.exec(text(report(all, { vacancies: { distinct: 9, opened: count, new: 9 - skipped, known: 0, skipped: skipped ? { location: skipped } : {}, openedSkipped } })))?.[0].replace("|Orbit opened ", "");
    expect([opened(7, 5, 3), opened(7, 3, 3), opened(7, 2, 2), opened(7, 1, 1)]).toEqual(["7 of the 9 vacancies, including 3 of the 5 it skipped.", "7 of the 9 vacancies, including all 3 it skipped.", "7 of the 9 vacancies, including both it skipped.", "7 of the 9 vacancies, including the one it skipped."]);
    expect([opened(4, 5), opened(5, 0), opened(9, 5, 5), opened(3, 9, 3), opened(0, 5)]).toEqual(["4 of the 9 vacancies.", "5 of the 9 vacancies.", "all 9 vacancies.", "3 of the 9 vacancies.", "none of the 9 vacancies."]);
  });

  it("says how many live searches ran when that is not one for each pair", () => {
    expect(text(report(all))).not.toContain("live search");
    expect(text(report(all, { searches: 5 }))).toContain("|5 live searches ran.|");
    const over = text(report(half, { searches: 14, reason: "search_limit" }));
    expect(over).toContain("|14 live searches ran, over the limit of 12.|");
    // Some of them may have been for the pairs without a record.
    expect(over).toContain("|Not finished · first next time|");
  });

  it("says when a search that was cut short opened more pages", () => {
    const cut = (undecided: number) => text(report(half, { searches: 3, vacancies: { distinct: 9, opened: 7, new: 1, known: 3, skipped: {}, undecided } }));
    expect(cut(2)).toContain("|2 more pages were opened, but what they showed was not recorded.|");
    expect(cut(1)).toContain("|1 more page was opened, but what it showed was not recorded.|");
    // That page may have been one of the two not known to be opened.
    expect(cut(1)).toContain("|Orbit opened 7 of the 9 vacancies.|1 more page");
    expect(text(report(half, { searches: 3, vacancies: { distinct: 2, opened: 0, new: 0, known: 0, skipped: { role: 2 }, undecided: 1 } }))).toContain("|Different kind of role|2|1 page was opened, but what it showed was not recorded.|");
    expect(text(report(half))).not.toContain("more page");
  });

  it("promises what comes first next time only until another search has run, then says which one checked it", () => {
    const gaps = report(["checked", "blocked", "untried", "unconfirmed"], { reason: "time_limit", searches: 2 });
    const none = text(gaps, "yesterday", new Map());
    expect(none).toContain("|Checked|Design Ops Lead|London · Hybrid|Not tried|Design Ops Lead|London · Remote|Not checked since.|Not confirmed|Service Designer|London · Remote|Not checked since.|Blocked|Service Designer|London · Hybrid|Not checked since.|");
    expect(none).not.toContain("next time");
    const by = (taskId: string, askedAt: string, older = false) => ({ taskId, askedAt: new Date(askedAt), older });
    const [today, yesterday] = [by("today", "2026-11-29T08:00:00Z"), by("yesterday", "2026-11-28T08:00:00Z")];
    const later = text(gaps, "yesterday", new Map([[1, by("before", "2026-11-25T09:00:00Z")], [2, today], [3, by("older", "2026-11-28T09:00:00Z", true)]]));
    expect(later).toContain("|Not tried|Design Ops Lead|London · Remote|Checked in a later search: today 08:00.|Not confirmed|Service Designer|London · Remote|Checked later, when the search of yesterday 09:00 ran.|Blocked|Service Designer|London · Hybrid|Checked in a later search: Wed 25 Nov 09:00.|");
    // The pairs one search checked are named together, apart from the others.
    const gap = (...checked: Array<typeof today | undefined>) => text(report(["checked", ...checked.map(() => "untried" as const)]), "yesterday", new Map(checked.flatMap((search, index) => search ? [[index + 1, search] as const] : [])));
    expect(gap(today, today)).toContain("|Both checked in a later search: today 08:00.|");
    expect(gap(yesterday, yesterday, yesterday)).toContain("|All 3 checked in a later search: yesterday 08:00.|");
    expect(gap(today, today, undefined)).toContain("|Not tried|Service Designer|London · Hybrid|Design Ops Lead|London · Remote|These 2 were checked in a later search: today 08:00.|Service Designer|London · Remote|Not checked since.|");
    expect(gap(yesterday, today)).toContain("|This one was checked in a later search: yesterday 08:00.|Design Ops Lead|London · Remote|This one was checked in a later search: today 08:00.|");
    // Two searches stay apart, also when their rows say the same.
    expect(gap(today, { ...today, taskId: "same minute" })).toContain("|This one was checked in a later search: today 08:00.|Design Ops Lead|London · Remote|This one was checked in a later search: today 08:00.|");
  });

  it("puts a blocked search next in line, and admits when nothing is known", () => {
    expect(text(report(["checked", "blocked"], { reason: "blocked" }))).toContain("|Blocked|Service Designer|London · Hybrid|Orbit will retry this one first next time.|");
    expect(text(report(half, { known: false }))).toBe("|No report was saved. We can’t tell which searches ran or how many vacancies Orbit considered.|");
  });

  it("names the day of the search before only when it was the day before", () => {
    const at = (iso: string) => new Date(iso);
    expect(missedWhen("2026-11-28T09:00:00Z", at("2026-11-29T09:00:00Z"), now, "Europe/London")).toBe("yesterday");
    expect(missedWhen("2026-11-27T09:00:00Z", at("2026-11-28T09:00:00Z"), now, "Europe/London")).toBe("the day before");
    expect(missedWhen("2026-11-29T07:00:00Z", at("2026-11-29T09:00:00Z"), now, "Europe/London")).toBe("last time");
    expect(missedWhen(null, now, now, "Europe/London")).toBe("last time");
  });
});
