import { describe, expect, it } from "vitest";
import type { SearchSchedule } from "../src/lib/settings";
import { isWatchlistSiteDue, nextCheckLabel, watchlistRowView, watchlistSearchState, type WatchlistCheckView, type WatchlistRowInput } from "../src/lib/watchlist-status";

const TZ = "Europe/London";
// Wednesday 2 December 2026, 10:00 in London.
const NOW = new Date("2026-12-02T10:00:00Z");
const OFF: SearchSchedule = { enabled: false, frequency: "weekdays", time: "09:00", days: [], maxJobs: 15 };
const WEEKDAYS: SearchSchedule = { ...OFF, enabled: true };

function check(overrides: Partial<WatchlistCheckView>): WatchlistCheckView {
  return { id: "c1", checkedAt: new Date("2026-12-02T09:02:00Z"), method: "full_list", outcome: "checked", complete: true, openCount: 38, newCount: 2, error: null, noteMd: null, ...overrides };
}

function row(overrides: Partial<WatchlistRowInput>): WatchlistRowInput {
  return {
    cadence: "daily", url: "https://careers.northwind.example", latest: null, latestGood: null, previousGood: null, goodChecks: 0,
    legacy: { checkedAt: null, findingsMd: null }, saved: [], notFit: 0, pending: 0, linkedIn: false, enabled: true, search: null,
    assistantLabel: "Orbit", schedule: OFF, timeZone: TZ, now: NOW, ...overrides,
  };
}

describe("which Watchlist sites are due", () => {
  it("checks a new site at once, a daily site once per local day and a weekly site after seven days", () => {
    expect(isWatchlistSiteDue(null, "daily", NOW, TZ)).toBe(true);
    expect(isWatchlistSiteDue(new Date("2026-12-02T00:30:00Z"), "daily", NOW, TZ)).toBe(false);
    expect(isWatchlistSiteDue(new Date("2026-12-01T23:30:00Z"), "daily", NOW, TZ)).toBe(true);
    expect(isWatchlistSiteDue(new Date("2026-11-30T09:00:00Z"), "weekly", NOW, TZ)).toBe(false);
    expect(isWatchlistSiteDue(new Date("2026-11-25T09:00:00Z"), "weekly", NOW, TZ)).toBe(true);
  });

  it("names the next check from the schedule when one is on", () => {
    expect(nextCheckLabel(new Date("2026-12-02T09:02:00Z"), "daily", WEEKDAYS, NOW, TZ)).toBe("tomorrow");
    // Friday's daily check is next read on Monday when searches run on weekdays.
    const friday = new Date("2026-12-04T10:00:00Z");
    expect(nextCheckLabel(new Date("2026-12-04T09:02:00Z"), "daily", WEEKDAYS, friday, TZ)).toBe("Mon 7 Dec");
  });

  it("says only a search checks a site when no search is scheduled", () => {
    expect(nextCheckLabel(new Date("2026-12-02T09:02:00Z"), "daily", OFF, NOW, TZ)).toBe("at a search from tomorrow");
    expect(nextCheckLabel(new Date("2026-11-27T09:02:00Z"), "weekly", OFF, NOW, TZ)).toBe("at a search from Fri 4 Dec");
    // Already due: the next search checks it, as before.
    expect(nextCheckLabel(new Date("2026-12-01T09:02:00Z"), "daily", OFF, NOW, TZ)).toBe("at the next search");
  });
});

describe("the report in each Watchlist row", () => {
  it("reports new roles since the last good check, what was saved and what did not fit", () => {
    const latest = check({});
    const view = watchlistRowView(row({ latest, latestGood: latest, previousGood: check({ id: "c0", checkedAt: new Date("2026-12-01T09:01:00Z") }), goodChecks: 2, saved: [{ roleId: "r1", jobId: "j1", title: "Design Operations Lead" }], notFit: 1 }));
    expect(view).toMatchObject({
      kind: "report",
      meta: { text: "checked today · 2 new, 1 saved", warn: false },
      headline: { text: "2 new since yesterday" },
      notFit: "1 didn’t fit",
      when: "Checked today 09:02 · next check at a search from tomorrow",
      coverage: "Read in full · 38 open roles",
    });
  });

  it("calls a first check all new and says how many roles wait for the next search", () => {
    const latest = check({ openCount: 64, newCount: 64 });
    const view = watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, saved: [{ roleId: "r1", jobId: "j1", title: "A" }, { roleId: "r2", jobId: "j2", title: "B" }], notFit: 50, pending: 12 }));
    expect(view).toMatchObject({ meta: { text: "first check today · 2 saved" }, headline: { text: "First check: all 64 are new" }, pending: "12 still to look at · Orbit continues at the next search" });
  });

  it("says the assistant is searching now only while a search is at work, and that one waiting to start is queued", () => {
    const latest = check({ openCount: 4, newCount: 4 });
    expect(watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, pending: 2, search: "running" }))).toMatchObject({ pending: "2 still to look at · Orbit is searching now" });
    expect(watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, pending: 2, search: "queued" }))).toMatchObject({ pending: "2 still to look at · search queued" });
    expect(watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, pending: 2, search: null }))).toMatchObject({ pending: "2 still to look at · Orbit continues at the next search" });
    expect(watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, pending: 2, search: "running", enabled: false }))).toMatchObject({ pending: "2 still to look at" });
    expect(watchlistRowView(row({ latest, latestGood: latest, goodChecks: 1, pending: 2, search: "queued", enabled: false }))).toMatchObject({ pending: "2 still to look at" });
  });

  it("tells a search at work from one that waits, one whose worker stopped and one on hold", () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const live = new Date("2026-12-02T10:05:00Z");
    const expired = new Date("2026-12-02T09:55:00Z");
    expect(watchlistSearchState([{ status: "running", leaseExpiresAt: live }], now)).toBe("running");
    expect(watchlistSearchState([{ status: "running", leaseExpiresAt: null }], now)).toBe("running");
    expect(watchlistSearchState([{ status: "queued", leaseExpiresAt: null }], now)).toBe("queued");
    expect(watchlistSearchState([{ status: "running", leaseExpiresAt: expired }], now)).toBe("queued");
    expect(watchlistSearchState([{ status: "waiting_for_user", leaseExpiresAt: null }], now)).toBeNull();
    expect(watchlistSearchState([], now)).toBeNull();
    // A search at work wins over another that waits behind it.
    expect(watchlistSearchState([{ status: "queued", leaseExpiresAt: null }, { status: "running", leaseExpiresAt: live }], now)).toBe("running");
  });

  it("marks a site the assistant read as possibly incomplete and shows its note", () => {
    const latest = check({ method: "assistant", checkedAt: new Date("2026-11-27T09:00:00Z"), newCount: 0, openCount: 3, noteMd: "Offer-stage role remains listed." });
    const view = watchlistRowView(row({ cadence: "weekly", latest, latestGood: latest, previousGood: check({ id: "c0", checkedAt: new Date("2026-11-20T09:00:00Z") }), goodChecks: 2 }));
    expect(view).toMatchObject({ meta: { text: "checked Fri 27 Nov · nothing new" }, headline: { text: "Nothing new" }, noteMd: "Offer-stage role remains listed.", when: "Checked Fri 27 Nov · next check at a search from Fri 4 Dec", coverage: "Read by Orbit · may miss roles" });
  });

  it("says why a site could not be checked, with the last good check and the next try", () => {
    const good = check({ id: "c0", checkedAt: new Date("2026-11-29T09:04:00Z"), openCount: 21, newCount: 21 });
    const failed = check({ id: "c1", checkedAt: new Date("2026-12-02T09:04:00Z"), outcome: "failed", error: "The site didn't answer", openCount: null, newCount: null });
    expect(watchlistRowView(row({ latest: failed, latestGood: good, goodChecks: 1, schedule: WEEKDAYS }))).toMatchObject({
      meta: { text: "couldn't check today", warn: true },
      headline: { text: "The site didn't answer at 09:04", warn: true },
      when: "Last good check Sun 29 Nov · next try tomorrow",
      coverage: "Read in full · 21 open roles",
    });
    const missed = check({ outcome: "not_checked", method: "assistant", openCount: null, newCount: null });
    expect(watchlistRowView(row({ latest: missed }))).toMatchObject({ meta: { text: "not checked today" }, headline: { text: "The search ended before Orbit read this site at 09:02" }, when: "No good check yet · the next search tries again" });
  });

  it("never calls a list read in part a full list, and says when a site waits for the next search", () => {
    const partial = check({ complete: false, error: "1 of the site's 2 job lists was not read" });
    expect(watchlistRowView(row({ latest: partial, latestGood: partial, goodChecks: 2 }))).toMatchObject({ coverage: "38 open roles read · 1 of the site's 2 job lists was not read" });
    const deferred = check({ id: "c2", outcome: "deferred", method: "assistant", openCount: null, newCount: null });
    expect(watchlistRowView(row({ latest: deferred, latestGood: check({ id: "c0", checkedAt: new Date("2026-11-30T09:00:00Z") }), goodChecks: 1 }))).toMatchObject({
      meta: { text: "waits for the next search", warn: false },
      headline: { text: "The last search had more sites than it reads at once; this one waits for the next" },
    });
  });

  it("states a list read in full rather than naming it like a link", () => {
    const one = check({ openCount: 1, newCount: 0 });
    expect(watchlistRowView(row({ latest: one, latestGood: one, goodChecks: 2 }))).toMatchObject({ coverage: "Read in full · 1 open role" });
  });

  it("does not call a first partial read that found nothing an empty site", () => {
    const empty = check({ complete: false, openCount: 0, newCount: 0, error: "4 roles in the list could not be read" });
    expect(watchlistRowView(row({ latest: empty, latestGood: empty, goodChecks: 1 }))).toMatchObject({ meta: { text: "first check today · nothing could be read" }, headline: { text: "First check: no roles could be read" } });
    // A list read in full that is empty, and a page the assistant read without roles, are empty.
    const none = check({ openCount: 0, newCount: 0 });
    expect(watchlistRowView(row({ latest: none, latestGood: none, goodChecks: 1 }))).toMatchObject({ meta: { text: "first check today · nothing open" }, headline: { text: "First check: no open roles" } });
    const read = check({ method: "assistant", complete: false, openCount: 0, newCount: 0 });
    expect(watchlistRowView(row({ latest: read, latestGood: read, goodChecks: 1 }))).toMatchObject({ meta: { text: "first check today · nothing open" }, headline: { text: "First check: no open roles" } });
  });

  it("keeps last results but drops next checks while Watchlist sites is off", () => {
    const latest = check({});
    const view = watchlistRowView(row({ latest, latestGood: latest, goodChecks: 2, enabled: false, pending: 3 }));
    expect(view).toMatchObject({ when: "Checked today 09:02", pending: "3 still to look at" });
  });

  it("falls back to owner MCP findings, and skips LinkedIn links", () => {
    expect(watchlistRowView(row({ legacy: { checkedAt: new Date("2026-12-01T08:00:00Z"), findingsMd: "Two roles." } }))).toEqual({ kind: "legacy", meta: "checked yesterday", findingsMd: "Two roles." });
    expect(watchlistRowView(row({ linkedIn: true }))).toMatchObject({ meta: "skipped · LinkedIn has its own search", emptyText: "Searches skip LinkedIn links here: LinkedIn has its own search." });
    expect(watchlistRowView(row({ linkedIn: true, enabled: false }))).toMatchObject({ meta: "skipped · LinkedIn has its own search" });
  });

  it("says a site not checked yet waits for the next search, unless Watchlist sites is off", () => {
    expect(watchlistRowView(row({}))).toEqual({ kind: "legacy", meta: "waits for the next search", findingsMd: null });
    expect(watchlistRowView(row({ enabled: false }))).toEqual({ kind: "legacy", meta: "not checked yet", findingsMd: null });
  });
});
