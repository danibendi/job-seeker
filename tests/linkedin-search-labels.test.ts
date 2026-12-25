import { describe, expect, it } from "vitest";
import { firstPassCoverageName, linkedinReadLabel, linkedinReadingLine, linkedinSkippedLabel, linkedinSkippedNote } from "../src/lib/linkedin-search-labels";

describe("LinkedIn lines on a search", () => {
  it("names the days a LinkedIn read covered", () => {
    expect(linkedinReadLabel(null, "UTC")).toBeNull();
    expect(linkedinReadLabel({ summary: "Public only" }, "UTC")).toBeNull();
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "bootstrap_30d" } }, "UTC")).toBe("LinkedIn initial search: past 30 days.");
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: 86_400, scan_started_at: "2026-12-20T08:00:00Z" } } }, "UTC")).toBe("LinkedIn daily search: past day.");
    // After days signed out, the read catches up from the last finished one.
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: 5 * 86_400, scan_started_at: "2026-12-20T08:00:00Z" } } }, "UTC")).toBe("LinkedIn search: past 5 days, since 15 Dec.");
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: 5 * 86_400, scan_started_at: "not a date" } } }, "UTC")).toBe("LinkedIn daily search: past day.");
    // A number no read could have used never breaks the page: it is read as the 30-day limit.
    for (const lookback of [1e20, Number.MAX_VALUE, 31 * 86_400]) {
      expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: lookback, scan_started_at: "2026-12-20T08:00:00Z" } } }, "UTC"), String(lookback)).toBe("LinkedIn search: past 30 days, since 20 Nov.");
    }
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: 5 * 86_400, scan_started_at: "-271821-04-20T00:00:00.000Z" } } }, "UTC")).toBe("LinkedIn daily search: past day.");
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "daily_1d", fresh: { lookback_seconds_at_start: -5, scan_started_at: "2026-12-20T08:00:00Z" } } }, "UTC")).toBe("LinkedIn daily search: past day.");
  });

  it("says why a search left LinkedIn out, and nothing for any other value", () => {
    expect(linkedinSkippedLabel("signed_out")).toBe("LinkedIn skipped: signed out. Sign in again in Settings → Search.");
    expect(linkedinSkippedLabel("not_connected")).toBe("LinkedIn skipped: not connected.");
    expect(linkedinSkippedLabel(null)).toBeNull();
    expect(linkedinSkippedLabel("worker text that must not be shown")).toBeNull();
  });

  it("says in one line why the reading rules left LinkedIn out", () => {
    expect(linkedinSkippedLabel("daily_done")).toBe("LinkedIn skipped: today's reading is done.");
    expect(linkedinSkippedLabel("resting", { until: "2026-12-28T09:30:00Z", cause: "check" }, "UTC")).toBe("LinkedIn skipped: resting until 28 Dec after LinkedIn asked for a check.");
    expect(linkedinSkippedLabel("resting", { until: "2026-12-28T09:30:00Z", cause: "refused" }, "UTC")).toBe("LinkedIn skipped: resting until 28 Dec after LinkedIn refused a page.");
    expect(linkedinSkippedLabel("resting", { until: "2026-12-28T09:30:00Z", cause: "signed_out" }, "UTC")).toBe("LinkedIn skipped: resting until 28 Dec after LinkedIn signed you out.");
    // The date is the owner's own: late evening in UTC is already the 29th further east.
    expect(linkedinSkippedLabel("resting", { until: "2026-12-28T23:30:00Z", cause: "check" }, "Asia/Tokyo")).toBe("LinkedIn skipped: resting until 29 Dec after LinkedIn asked for a check.");
    expect(linkedinSkippedLabel("busy")).toBe("LinkedIn skipped: a LinkedIn reading is already running.");
    expect(linkedinSkippedLabel("outside_hours")).toBe("LinkedIn skipped: outside its reading hours.");
    expect(linkedinSkippedLabel("read_recently", { hours: 3 })).toBe("LinkedIn skipped: it was read less than 3 hours ago.");
    expect(linkedinSkippedLabel("read_recently", { hours: 1 })).toBe("LinkedIn skipped: it was read less than an hour ago.");
    // A detail that is missing or is not what the app wrote never reaches the page.
    expect(linkedinSkippedLabel("read_recently", { hours: "<b>soon</b>" })).toBe("LinkedIn skipped: it was read a short while ago.");
    expect(linkedinSkippedLabel("resting")).toBe("LinkedIn skipped: resting after LinkedIn asked for a check.");
    expect(linkedinSkippedLabel("resting", { until: "not a date", cause: "worker text" })).toBe("LinkedIn skipped: resting after LinkedIn asked for a check.");
    expect(linkedinSkippedNote({ status: "cancelled", linkedinSkipped: "resting", linkedinSkippedDetail: { until: "2026-12-28T09:30:00Z", cause: "check" } }, "UTC")).toBe("LinkedIn skipped: resting until 28 Dec after LinkedIn asked for a check.");
    expect(linkedinSkippedNote({ status: "queued", linkedinSkipped: "daily_done" })).toBeNull();
    expect(linkedinSkippedLabel("month_spent")).toBe("LinkedIn skipped: this month's LinkedIn budget is used up.");
    expect(linkedinSkippedLabel("plan_changed")).toBe("LinkedIn skipped: this reading is no longer planned.");
    expect(linkedinSkippedLabel("source_off")).toBe("LinkedIn skipped: it is not one of your search sources.");
  });

  it("tells the operator what one reading did and cost", () => {
    // A reading as its own row keeps it: the attempt it was, and its numbers.
    const reading = { attempt: 1, resultPages: 5, jobPages: 10, seconds: 840, trafficMb: 9.812, costUsd: 0.0631 };
    expect(linkedinReadingLine(reading)).toBe("LinkedIn reading: 5 result pages, 10 job pages, 14 min, 9.8 MB, $0.06.");
    expect(linkedinReadingLine({ ...reading, resultPages: 1, jobPages: 1, seconds: 41, trafficMb: 0.31, costUsd: 0.003 }))
      .toBe("LinkedIn reading: 1 result page, 1 job page, under 1 min, 0.3 MB, under $0.01.");
    // No browser was started: nothing was read and nothing spent.
    expect(linkedinReadingLine({ ...reading, resultPages: 0, jobPages: 0, seconds: 3, trafficMb: 0, costUsd: 0 }))
      .toBe("LinkedIn reading: 0 result pages, 0 job pages, under 1 min, 0 MB, $0.00.");
    // The provider had not confirmed the browser stopped: the figures are not final, so none are shown.
    expect(linkedinReadingLine({ ...reading, trafficMb: null, costUsd: null }))
      .toBe("LinkedIn reading: 5 result pages, 10 job pages, 14 min, size and cost not reported.");
    expect(linkedinReadingLine({ ...reading, trafficMb: 9.812, costUsd: null }))
      .toBe("LinkedIn reading: 5 result pages, 10 job pages, 14 min, size and cost not reported.");
    // A task that was taken up again shows each of its readings, named by its attempt.
    expect(linkedinReadingLine(reading, true)).toBe("LinkedIn reading (attempt 1): 5 result pages, 10 job pages, 14 min, 9.8 MB, $0.06.");
    // A reading that ended with no word from its worker is said to be one.
    const silent = { attempt: 2, resultPages: null, jobPages: null, seconds: null, trafficMb: null, costUsd: null };
    expect(linkedinReadingLine(silent, true)).toBe("LinkedIn reading (attempt 2): no report from the worker; counted as its whole allowance.");
    expect(linkedinReadingLine(silent)).toBe("LinkedIn reading: no report from the worker; counted as its whole allowance.");
  });

  it("names the length the first pass began with", () => {
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "bootstrap_30d", backfill: { lookback_seconds_at_start: 14 * 86_400 } } }, "UTC")).toBe("LinkedIn initial search: past 14 days.");
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "bootstrap_30d", backfill: { lookback_seconds_at_start: 30 * 86_400 } } }, "UTC")).toBe("LinkedIn initial search: past 30 days.");
    expect(linkedinReadLabel({ linkedin_coverage: { phase: "bootstrap_30d", backfill: { lookback_seconds_at_start: "soon" } } }, "UTC")).toBe("LinkedIn initial search: past 30 days.");
    // The operator's coverage lines name the same length.
    expect(firstPassCoverageName({ lookback_seconds_at_start: 14 * 86_400 })).toBe("Initial search, past 14 days");
    expect(firstPassCoverageName({ lookback_seconds_at_start: 86_400 })).toBe("Initial search, past day");
    expect(firstPassCoverageName(undefined)).toBe("Initial search, past 30 days");
  });

  it("shows the reason on a search that ran or was cancelled, not on one queued again", () => {
    // Activity's search list: a LinkedIn-only search cancelled at its claim says why in both states.
    expect(linkedinSkippedNote({ status: "cancelled", linkedinSkipped: "signed_out" })).toBe("LinkedIn skipped: signed out. Sign in again in Settings → Search.");
    expect(linkedinSkippedNote({ status: "cancelled", linkedinSkipped: "not_connected" })).toBe("LinkedIn skipped: not connected.");
    expect(linkedinSkippedNote({ status: "succeeded", linkedinSkipped: "signed_out" })).toBe("LinkedIn skipped: signed out. Sign in again in Settings → Search.");
    // After Retry the next claim reads the connection again.
    expect(linkedinSkippedNote({ status: "queued", linkedinSkipped: "signed_out" })).toBeNull();
    expect(linkedinSkippedNote({ status: "cancelled", linkedinSkipped: null })).toBeNull();
  });
});
