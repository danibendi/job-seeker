import { describe, expect, it } from "vitest";
import { linkedinReadLabel, linkedinSkippedLabel, linkedinSkippedNote } from "../src/lib/linkedin-search-labels";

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
