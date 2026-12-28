import { describe, expect, it } from "vitest";
import { isPostingMoved, movedToClosedRecently, postingCheckDue, postingDayLabel, postingMoveExplanation, postingMoveReason, postingNotice, postingRowWarning, type PostingFields } from "../src/lib/posting-status";

const now = new Date("2026-12-01T09:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
const role = (patch: Partial<PostingFields> = {}): PostingFields => ({
  status: "sourced", statusChangedAt: daysAgo(3), source: "Employer careers site", url: "https://careers.employer.example/jobs/1", discoveredAt: daysAgo(3),
  postingCheckedAt: null, postingCheckResult: null, postingSeenOpenAt: null, postingMovedAt: null, postingMovedReason: null, postingBroughtBackAt: null,
  ...patch,
});

describe("posting re-check rules", () => {
  it("checks undecided and shortlisted public roles at most once a day, never LinkedIn or applied roles", () => {
    expect(postingCheckDue(role(), now, "UTC")).toBe(true);
    expect(postingCheckDue(role({ status: "to_apply" }), now, "UTC")).toBe(true);
    // Once per calendar day in the workspace time zone: 08:00 today is done, 23:59 yesterday is due.
    expect(postingCheckDue(role({ postingCheckedAt: new Date("2026-12-01T08:00:00Z") }), now, "UTC")).toBe(false);
    expect(postingCheckDue(role({ postingCheckedAt: new Date("2026-11-30T23:59:00Z") }), now, "UTC")).toBe(true);
    expect(postingCheckDue(role({ postingCheckedAt: new Date("2026-11-30T23:59:00Z") }), now, "Asia/Jerusalem")).toBe(false);
    expect(postingCheckDue(role({ status: "applied" }), now, "UTC")).toBe(false);
    expect(postingCheckDue(role({ source: "linkedin" }), now, "UTC")).toBe(false);
    expect(postingCheckDue(role({ url: "https://www.linkedin.com/jobs/view/1" }), now, "UTC")).toBe(false);
  });

  it("reads a source without the white space around it, and a LinkedIn address as a URL parser does", () => {
    expect(postingCheckDue(role({ source: " LinkedIn\u00a0" }), now, "UTC")).toBe(false);
    expect(postingCheckDue(role({ url: "https://x@linkedin.com/jobs/view/1" }), now, "UTC")).toBe(false);
    expect(postingMoveReason(role({ source: " Manual\u00a0", discoveredAt: daysAgo(40), postingCheckedAt: now }), now, "UTC")).toBeNull();
  });

  it("moves a closed posting, and a role not seen open for 30 days, unless it was brought back", () => {
    expect(postingMoveReason(role(), now, "UTC", "closed")).toBe("posting_closed");
    expect(postingMoveReason(role({ discoveredAt: daysAgo(40) }), now, "UTC", "open")).toBeNull();
    expect(postingMoveReason(role({ discoveredAt: daysAgo(40), postingCheckedAt: now }), now, "UTC", "unknown")).toBe("not_seen_open");
    expect(postingMoveReason(role({ source: "linkedin", discoveredAt: daysAgo(40) }), now, "UTC")).toBe("not_seen_open");
    expect(postingMoveReason(role({ source: "linkedin", discoveredAt: daysAgo(10) }), now, "UTC")).toBeNull();
    expect(postingMoveReason(role({ discoveredAt: daysAgo(40), postingBroughtBackAt: daysAgo(1) }), now, "UTC", "closed")).toBeNull();
    expect(postingMoveReason(role({ status: "applied" }), now, "UTC", "closed")).toBeNull();
  });

  it("never moves a role by age while its check is still due or in progress, or a role the owner added", () => {
    expect(postingMoveReason(role({ discoveredAt: daysAgo(40) }), now, "UTC")).toBeNull();
    const checkedToday = { discoveredAt: daysAgo(40), postingCheckedAt: daysAgo(0.1), postingCheckResult: "unknown" as const };
    expect(postingMoveReason(role({ ...checkedToday, postingCheckClaimedAt: new Date(now.getTime() - 30_000) }), now, "UTC")).toBeNull();
    expect(postingMoveReason(role({ ...checkedToday, postingCheckClaimedAt: daysAgo(0.05) }), now, "UTC")).toBe("not_seen_open");
    expect(postingMoveReason(role({ source: "manual", discoveredAt: daysAgo(40), postingCheckedAt: now }), now, "UTC", "unknown")).toBeNull();
    expect(postingMoveReason(role({ source: "manual" }), now, "UTC", "closed")).toBe("posting_closed");
  });

  it("says when a posting was last seen open and warns after 7 days", () => {
    expect(postingNotice(role({ postingSeenOpenAt: now, postingCheckedAt: now, postingCheckResult: "open" }), now, "UTC")).toEqual({ text: "Seen open today", warn: false });
    expect(postingNotice(role({ discoveredAt: daysAgo(10), postingCheckResult: "unknown", postingCheckedAt: now }), now, "UTC")).toEqual({ text: "Not seen open since 21 Nov", warn: true });
    expect(postingRowWarning(role({ discoveredAt: daysAgo(2) }), now, "UTC")).toBeNull();
    expect(postingNotice(role({ status: "applied" }), now, "UTC")).toBeNull();
  });

  it("says yesterday by calendar date across a clock change", () => {
    // 23:30 in New York on 1 Nov 2026, the day clocks went back; 24 hours earlier is still 1 Nov.
    const lateNight = new Date("2026-11-02T04:30:00Z");
    expect(postingDayLabel(new Date("2026-10-31T16:00:00Z"), lateNight, "America/New_York")).toBe("yesterday");
    expect(postingDayLabel(new Date("2026-11-01T12:00:00Z"), lateNight, "America/New_York")).toBe("today");
  });

  it("explains a moved role and labels it in Closed", () => {
    const closed = role({ status: "archived", statusChangedAt: now, postingMovedReason: "posting_closed", postingMovedAt: now, postingCheckedAt: now, postingCheckResult: "closed" });
    expect(postingRowWarning(closed, now, "UTC")).toBe("Posting closed");
    expect(postingNotice(closed, now, "UTC")).toEqual({ text: "Closed when checked today", warn: true });
    expect(postingMoveExplanation(closed, now, "UTC", "Orbit")).toBe("The posting had closed when Orbit checked it today.");
    const stale = role({ status: "archived", statusChangedAt: now, source: "linkedin", discoveredAt: new Date("2026-10-02T10:00:00Z"), postingMovedReason: "not_seen_open", postingMovedAt: now });
    expect(postingRowWarning(stale, now, "UTC")).toBe("Not seen open since 2 Oct");
    expect(postingMoveExplanation(stale, now, "UTC", "Orbit")).toBe("Not seen open since 2 Oct, so Orbit moved it today. It may still be open.");
  });

  it("forgets a move once a later status change supersedes it", () => {
    const rearchived = role({ status: "archived", statusChangedAt: now, postingMovedReason: "posting_closed", postingMovedAt: daysAgo(2) });
    expect(isPostingMoved(rearchived)).toBe(false);
    expect(postingRowWarning(rearchived, now, "UTC")).toBeNull();
  });
});

describe("roles a posting check moved to Closed in the past week", () => {
  const moved = (days: number, patch: Partial<PostingFields> = {}) => role({ status: "archived", statusChangedAt: daysAgo(days), postingMovedAt: daysAgo(days), postingMovedReason: "posting_closed", ...patch });

  it("are the ones Home's line counts: moved by a check, at most seven days ago", () => {
    expect(movedToClosedRecently(moved(0), now)).toBe(true);
    expect(movedToClosedRecently(moved(7), now)).toBe(true);
    expect(movedToClosedRecently(moved(8), now)).toBe(false);
  });

  it("leave out a role she archived herself afterwards, and one she closed herself", () => {
    // Brought back and archived again by hand: the status changed after the check's move.
    expect(movedToClosedRecently(moved(2, { statusChangedAt: daysAgo(1) }), now)).toBe(false);
    expect(movedToClosedRecently(role({ status: "irrelevant", statusChangedAt: daysAgo(1) }), now)).toBe(false);
  });
});
