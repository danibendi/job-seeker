import { describe, expect, it } from "vitest";
import {
  LINKEDIN_PACING_DEFAULTS,
  linkedinPacingSettings,
  linkedinRamping,
  linkedinReadDecision,
  localDay,
  nextLinkedinReadTime,
  firstDayOfNextMonth,
  paceFromTask,
  readingCost,
  readingEnding,
  readingInDoubt,
  restAfterRefusal,
  restAfterSignIn,
  sittingRecord,
  storedPace,
  troubleKeptBeside,
  troubleRank,
  wakingHoursEnd,
  withStoredPace,
  withoutStoredPace,
  zonedMinuteToUtc,
  type LinkedinPacingSettings,
  type PacingInput,
  type ReadPurpose,
  type SittingSummary,
} from "@/lib/linkedin-pacing";

const settings = LINKEDIN_PACING_DEFAULTS;
// A fictional owner in a zone two hours ahead of UTC in summer, one in winter.
const zone = "Europe/Helsinki";
const at = (iso: string) => new Date(iso);
const longAgo = at("2026-01-01T00:00:00Z");

function sitting(startedAt: string, minutes: number, changes: Partial<SittingSummary> = {}): SittingSummary {
  return {
    startedAt: at(startedAt), endedAt: new Date(at(startedAt).getTime() + minutes * 60_000),
    allowedResultPages: 10, allowedJobPages: 20, allowedSeconds: 1_800,
    resultPages: 6, jobPages: 12, seconds: minutes * 60,
    stopReason: "finished", trouble: null, leftJobPages: 0, leftSearches: 0,
    ...changes,
  };
}

function input(now: string, changes: Partial<PacingInput> = {}): PacingInput {
  return { now: at(now), timeZone: zone, connectedAt: longAgo, restUntil: null, restCause: null, today: [], open: false, ...changes };
}

/**
 * The decision for a reading. A reading that is granted must end by a fixed
 * moment, the time of the grant plus its seconds: that is checked here for
 * every grant, and the moment is then left out so a test names the numbers.
 */
function decide(rules: LinkedinPacingSettings, state: PacingInput, purpose: ReadPurpose) {
  const decision = linkedinReadDecision(rules, state, purpose);
  if (!decision.allowed) return decision;
  const { deadlineAt, ...pace } = decision.pace;
  expect(deadlineAt).toBe(new Date(state.now.getTime() + pace.maxSeconds * 1_000).toISOString());
  return { allowed: true, pace };
}

/** A moment as the owner's clock shows it. */
const helsinki = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, dateStyle: "short", timeStyle: "short", hourCycle: "h23" }).format(date);

/** A fixed list of draws, so a test names the exact minute it expects. */
function draws(...values: number[]) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

describe("installation settings", () => {
  it("uses the proposed values when nothing is set", () => {
    expect(linkedinPacingSettings({})).toEqual({
      sittingResultPages: 10, sittingJobPages: 20, sittingSeconds: 1_800,
      dailySittings: 2, dailyResultPages: 20, dailyJobPages: 40, dailySeconds: 3_600,
      profileSaveSeconds: 120, sittingGapSeconds: 10_800, windowStartMinute: 480, windowEndMinute: 1_200,
      rampDays: 3, restDaysAfterCheck: [3, 7, 14], restDaysAfterSignOut: 1, restDaysAfterRefusal: 2,
      firstPassDays: 14, monthlyUsd: 15,
    });
  });

  it("has a monthly spending ceiling unless the installation says off", () => {
    const monthly = (value: string | undefined) => linkedinPacingSettings({ COMPASS_LINKEDIN_MONTHLY_USD: value }).monthlyUsd;
    expect(monthly("40")).toBe(40);
    expect(monthly("1")).toBe(1);
    expect(monthly("500")).toBe(500);
    // "off" is the only way to have no ceiling; a forgotten or mistyped value keeps the default.
    expect(monthly("off")).toBeNull();
    expect(monthly(" OFF ")).toBeNull();
    for (const forgotten of [undefined, "", "  ", "0", "501", "9999", "-5", "12.5", "none", "unlimited", "null"]) expect(monthly(forgotten)).toBe(15);
  });

  it("takes every ceiling, window and rest period from its setting", () => {
    expect(linkedinPacingSettings({
      COMPASS_LINKEDIN_SITTING_RESULT_PAGES: "6", COMPASS_LINKEDIN_SITTING_JOB_PAGES: "12", COMPASS_LINKEDIN_SITTING_MINUTES: "20",
      COMPASS_LINKEDIN_DAILY_SITTINGS: "1", COMPASS_LINKEDIN_DAILY_RESULT_PAGES: "6", COMPASS_LINKEDIN_DAILY_JOB_PAGES: "12",
      COMPASS_LINKEDIN_DAILY_MINUTES: "20", COMPASS_LINKEDIN_SITTING_GAP_HOURS: "5", COMPASS_LINKEDIN_READ_WINDOW: "09:30-18:00",
      COMPASS_LINKEDIN_RAMP_DAYS: "7", COMPASS_LINKEDIN_REST_DAYS_AFTER_CHECK: "5, 10, 20",
      COMPASS_LINKEDIN_REST_DAYS_AFTER_SIGN_OUT: "2", COMPASS_LINKEDIN_REST_DAYS_AFTER_REFUSAL: "4", COMPASS_LINKEDIN_FIRST_PASS_DAYS: "14",
      COMPASS_LINKEDIN_PROFILE_SAVE_SECONDS: "240", COMPASS_LINKEDIN_MONTHLY_USD: "25",
    })).toEqual({
      sittingResultPages: 6, sittingJobPages: 12, sittingSeconds: 1_200,
      dailySittings: 1, dailyResultPages: 6, dailyJobPages: 12, dailySeconds: 1_200,
      profileSaveSeconds: 240, sittingGapSeconds: 18_000, windowStartMinute: 570, windowEndMinute: 1_080,
      rampDays: 7, restDaysAfterCheck: [5, 10, 20], restDaysAfterSignOut: 2, restDaysAfterRefusal: 4,
      firstPassDays: 14, monthlyUsd: 25,
    });
  });

  it("keeps the default for a value that is unreadable or out of range, and never throws", () => {
    const odd = linkedinPacingSettings({
      COMPASS_LINKEDIN_SITTING_RESULT_PAGES: "400", COMPASS_LINKEDIN_SITTING_JOB_PAGES: "-3", COMPASS_LINKEDIN_SITTING_MINUTES: "all day",
      COMPASS_LINKEDIN_DAILY_SITTINGS: "0", COMPASS_LINKEDIN_READ_WINDOW: "20:00-08:00", COMPASS_LINKEDIN_REST_DAYS_AFTER_CHECK: "3,,x",
      COMPASS_LINKEDIN_PROFILE_SAVE_SECONDS: "0", COMPASS_LINKEDIN_FIRST_PASS_DAYS: "90", COMPASS_LINKEDIN_SITTING_GAP_HOURS: "0.5",
    });
    expect(odd).toEqual(LINKEDIN_PACING_DEFAULTS);
    expect(linkedinPacingSettings({ COMPASS_LINKEDIN_READ_WINDOW: "09:00-09:30" }).windowStartMinute).toBe(480);
  });
});

describe("local time", () => {
  it("finds the moment a local clock shows a given minute, across clock changes", () => {
    expect(zonedMinuteToUtc("2026-07-10", 480, zone).toISOString()).toBe("2026-07-10T05:00:00.000Z");
    expect(zonedMinuteToUtc("2026-12-10", 480, zone).toISOString()).toBe("2026-12-10T06:00:00.000Z");
    // The day the clocks go back (25 October 2026): 08:00 is still 08:00 on the wall.
    expect(zonedMinuteToUtc("2026-10-25", 480, zone).toISOString()).toBe("2026-10-25T06:00:00.000Z");
    expect(zonedMinuteToUtc("2026-03-29", 1_200, zone).toISOString()).toBe("2026-03-29T17:00:00.000Z");
    expect(zonedMinuteToUtc("2026-12-10", 480, "UTC").toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(localDay(at("2026-12-10T22:30:00Z"), zone)).toBe("2026-12-11");
  });

  it("gives the moment of the jump for a time the clock skips, and one fixed moment for a time shown twice", () => {
    // 29 March 2026: at 03:00 the clock in this zone jumps to 04:00 (01:00 UTC). 03:30 never shows.
    expect(zonedMinuteToUtc("2026-03-29", 210, zone).toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(zonedMinuteToUtc("2026-03-29", 180, zone).toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(zonedMinuteToUtc("2026-03-29", 179, zone).toISOString()).toBe("2026-03-29T00:59:00.000Z");
    expect(zonedMinuteToUtc("2026-03-29", 240, zone).toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(zonedMinuteToUtc("2026-03-29", 241, zone).toISOString()).toBe("2026-03-29T01:01:00.000Z");
    // 25 October 2026: 03:30 shows twice (00:30 and 01:30 UTC). The answer is one of them, always the same.
    const twice = zonedMinuteToUtc("2026-10-25", 210, zone).toISOString();
    expect(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]).toContain(twice);
    expect(zonedMinuteToUtc("2026-10-25", 210, zone).toISOString()).toBe(twice);
    expect(firstDayOfNextMonth("2026-12-10")).toBe("2027-01-01");
    expect(firstDayOfNextMonth("2026-02-28")).toBe("2026-03-01");
  });
});

describe("whether LinkedIn may be read now", () => {
  it("allows the first sitting of the day at its full size", () => {
    expect(decide(settings, input("2026-12-10T09:00:00Z"), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_800 } });
  });

  it("never runs two sittings at once", () => {
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, input("2026-12-10T09:00:00Z", { open: true }), purpose)).toEqual({ allowed: false, reason: "busy" });
    }
  });

  it("reads nothing during a rest, and says until when and why", () => {
    const resting = input("2026-12-10T09:00:00Z", { restUntil: at("2026-12-12T09:00:00Z"), restCause: "refused" });
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, resting, purpose)).toEqual({ allowed: false, reason: "resting", until: "2026-12-12T09:00:00.000Z", cause: "refused" });
    }
    expect(decide(settings, { ...resting, restCause: "something else" }, "planned")).toMatchObject({ cause: "check" });
    // The rest is over: reading comes back, at half size for the ramp days.
    expect(decide(settings, { ...resting, now: at("2026-12-12T09:00:01Z") }, "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 } });
  });

  it("reads once a day at half size for three days after any sign-in", () => {
    const connectedAt = at("2026-12-10T08:00:00Z");
    expect(decide(settings, input("2026-12-10T09:00:00Z", { connectedAt }), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 5, maxJobPages: 10, maxSeconds: 900 } });
    const oneDone = [sitting("2026-12-12T07:00:00Z", 15, { allowedResultPages: 5, allowedJobPages: 10, allowedSeconds: 900, resultPages: 2, jobPages: 3, leftJobPages: 40 })];
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, input("2026-12-12T15:00:00Z", { connectedAt, today: oneDone }), purpose)).toEqual({ allowed: false, reason: "daily_done" });
    }
    expect(linkedinRamping(settings, { now: at("2026-12-13T07:59:59Z"), connectedAt, restUntil: null })).toBe(true);
    expect(linkedinRamping(settings, { now: at("2026-12-13T08:00:00Z"), connectedAt, restUntil: null })).toBe(false);
    expect(linkedinRamping({ ...settings, rampDays: 0 }, { now: connectedAt, connectedAt, restUntil: null })).toBe(false);
    expect(linkedinRamping(settings, { now: connectedAt, connectedAt: null, restUntil: null })).toBe(false);
  });

  it("plans a second sitting only when the first left work unread, and never within three hours", () => {
    const nothingLeft = [sitting("2026-12-10T07:00:00Z", 20)];
    const workLeft = [sitting("2026-12-10T07:00:00Z", 20, { leftJobPages: 14 })];
    const searchesLeft = [sitting("2026-12-10T07:00:00Z", 20, { leftSearches: 2 })];
    const unknown = [sitting("2026-12-10T07:00:00Z", 20, { leftJobPages: null, leftSearches: null })];
    const afternoon = "2026-12-10T12:00:00Z";
    expect(decide(settings, input(afternoon, { today: nothingLeft }), "planned")).toEqual({ allowed: false, reason: "daily_done" });
    // Not knowing what is left is not a reason to read more.
    expect(decide(settings, input(afternoon, { today: unknown }), "planned")).toEqual({ allowed: false, reason: "daily_done" });
    expect(decide(settings, input(afternoon, { today: workLeft }), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_800 } });
    expect(decide(settings, input(afternoon, { today: searchesLeft }), "planned")).toMatchObject({ allowed: true });
    // The first sitting ended at 07:20; three hours later is 10:20.
    expect(decide(settings, input("2026-12-10T10:19:59Z", { today: workLeft }), "planned")).toEqual({ allowed: false, reason: "read_recently", hours: 3 });
    expect(decide(settings, input("2026-12-10T10:20:00Z", { today: workLeft }), "planned")).toMatchObject({ allowed: true });
  });

  it("lets a Search now use the second sitting for new roles, inside the same ceilings", () => {
    const nothingLeft = [sitting("2026-12-10T07:00:00Z", 20)];
    expect(decide(settings, input("2026-12-10T12:00:00Z", { today: nothingLeft }), "search_now")).toMatchObject({ allowed: true });
    expect(decide(settings, input("2026-12-10T08:00:00Z", { today: nothingLeft }), "search_now")).toEqual({ allowed: false, reason: "read_recently", hours: 3 });
    const two = [...nothingLeft, sitting("2026-12-10T12:00:00Z", 20)];
    expect(decide(settings, input("2026-12-10T17:00:00Z", { today: two }), "search_now")).toEqual({ allowed: false, reason: "daily_done" });
  });

  it("gives the second sitting only what the day has left", () => {
    const heavy = [sitting("2026-12-10T07:00:00Z", 28, { resultPages: 10, jobPages: 20, seconds: 2_400, leftJobPages: 30 })];
    expect(decide(settings, input("2026-12-10T12:00:00Z", { today: heavy }), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_200 } });
    const tight = { ...settings, dailyResultPages: 12, dailyJobPages: 25 };
    expect(decide(tight, input("2026-12-10T12:00:00Z", { today: heavy }), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 2, maxJobPages: 5, maxSeconds: 1_200 } });
    // Under five minutes, or no job pages, is not worth opening LinkedIn for.
    expect(decide({ ...settings, dailySeconds: 2_600 }, input("2026-12-10T12:00:00Z", { today: heavy }), "planned")).toEqual({ allowed: false, reason: "daily_done" });
    expect(decide({ ...settings, dailyJobPages: 20 }, input("2026-12-10T12:00:00Z", { today: heavy }), "planned")).toEqual({ allowed: false, reason: "daily_done" });
  });

  it("reads nothing more on a day a reading ended without its worker's report", () => {
    // What that reading met is not known, so the day ends there, whoever asks.
    const silent = [sitting("2026-12-10T07:00:00Z", 30, { resultPages: null, jobPages: null, seconds: null, stopReason: "lease_expired", leftJobPages: null, leftSearches: null })];
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, input("2026-12-10T10:00:00Z", { today: silent }), purpose)).toEqual({ allowed: false, reason: "daily_done" });
      expect(decide({ ...settings, dailySittings: 4 }, input("2026-12-10T17:00:00Z", { today: silent }), purpose)).toEqual({ allowed: false, reason: "daily_done" });
    }
    expect(helsinki(nextLinkedinReadTime(settings, input("2026-12-10T10:00:00Z", { today: silent }), draws(0)))).toBe("11/12/2026, 08:00");
    // The next day starts afresh.
    expect(decide(settings, input("2026-12-11T07:00:00Z", { lastBeforeToday: silent[0] }), "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_800 } });
  });

  it("reads nothing more on a day a reading left doubt about what it met", () => {
    // It reported its numbers and no trouble, with work left for a second reading.
    const reported = sitting("2026-12-10T07:00:00Z", 30, { resultPages: 2, jobPages: 3, seconds: 900, leftJobPages: 4, leftSearches: 1 });
    expect(decide(settings, input("2026-12-10T11:00:00Z", { today: [reported] }), "planned").allowed).toBe(true);
    const doubtful = [{ ...reported, inDoubt: true }];
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, input("2026-12-10T11:00:00Z", { today: doubtful }), purpose)).toEqual({ allowed: false, reason: "daily_done" });
    }
    expect(helsinki(nextLinkedinReadTime(settings, input("2026-12-10T11:00:00Z", { today: doubtful }), draws(0)))).toBe("11/12/2026, 08:00");
    expect(decide(settings, input("2026-12-11T07:00:00Z", { lastBeforeToday: doubtful[0] }), "planned").allowed).toBe(true);
  });

  it("keeps the first days after a sign-in inside the day's own ceilings, and never under five minutes", () => {
    const connectedAt = at("2026-12-10T08:00:00Z");
    const fresh = input("2026-12-10T09:00:00Z", { connectedAt });
    // The smallest day an installation can set: one result page, one job page, five minutes.
    const smallest = { ...settings, dailyResultPages: 1, dailyJobPages: 1, dailySeconds: 300 };
    expect(decide(smallest, fresh, "planned")).toEqual({ allowed: true, pace: { maxResultPages: 1, maxJobPages: 1, maxSeconds: 300 } });
    // Half of a five-minute reading would be under the shortest reading: it stays five minutes and is still allowed.
    const short = { ...settings, sittingSeconds: 300 };
    expect(decide(short, fresh, "planned")).toEqual({ allowed: true, pace: { maxResultPages: 5, maxJobPages: 10, maxSeconds: 300 } });
    expect(decide({ ...short, sittingResultPages: 1, sittingJobPages: 1 }, fresh, "planned"))
      .toEqual({ allowed: true, pace: { maxResultPages: 1, maxJobPages: 1, maxSeconds: 300 } });
    // One reading a day while it lasts, whatever the day's ceilings would leave.
    const done = [sitting("2026-12-10T09:00:00Z", 5, { allowedResultPages: 1, allowedJobPages: 1, allowedSeconds: 300, resultPages: 1, jobPages: 1, leftSearches: 3 })];
    expect(decide(short, input("2026-12-10T15:00:00Z", { connectedAt, today: done }), "search_now")).toEqual({ allowed: false, reason: "daily_done" });
  });

  it("stops for the month once its spending ceiling is reached", () => {
    for (const purpose of ["planned", "search_now"] as const) {
      expect(decide(settings, input("2026-12-10T09:00:00Z", { monthSpentUsd: 15 }), purpose)).toEqual({ allowed: false, reason: "month_spent" });
      expect(decide(settings, input("2026-12-10T09:00:00Z", { monthSpentUsd: 21.4 }), purpose)).toEqual({ allowed: false, reason: "month_spent" });
      // Checked before a reading starts: a month can pass its ceiling by one reading's cost.
      expect(decide(settings, input("2026-12-10T09:00:00Z", { monthSpentUsd: 14.99 }), purpose)).toMatchObject({ allowed: true });
      expect(decide({ ...settings, monthlyUsd: null }, input("2026-12-10T09:00:00Z", { monthSpentUsd: 900 }), purpose)).toMatchObject({ allowed: true });
    }
    // A rest is said first: it is the reason that matters to the owner.
    expect(decide(settings, input("2026-12-10T09:00:00Z", { monthSpentUsd: 15, restUntil: at("2026-12-12T09:00:00Z"), restCause: "check" }), "planned")).toMatchObject({ reason: "resting" });
  });

  it("reads nothing more on a day LinkedIn refused, slowed down or asked for a check", () => {
    for (const stopReason of ["source_backoff", "authentication_required"]) {
      const stopped = [sitting("2026-12-10T07:00:00Z", 6, { stopReason, trouble: "slow", leftJobPages: 30 })];
      for (const purpose of ["planned", "search_now"] as const) {
        expect(decide(settings, input("2026-12-10T15:00:00Z", { today: stopped }), purpose)).toEqual({ allowed: false, reason: "daily_done" });
      }
    }
    // A sitting broken by the browser provider counts as a sitting; a later one is still possible.
    const broken = [sitting("2026-12-10T07:00:00Z", 2, { stopReason: "browser_unavailable", resultPages: 1, jobPages: 0, leftJobPages: null, leftSearches: null })];
    expect(decide(settings, input("2026-12-10T08:00:00Z", { today: broken }), "search_now")).toEqual({ allowed: false, reason: "read_recently", hours: 3 });
    expect(decide(settings, input("2026-12-10T12:00:00Z", { today: broken }), "search_now")).toMatchObject({ allowed: true });
    expect(decide(settings, input("2026-12-10T12:00:00Z", { today: broken }), "planned")).toEqual({ allowed: false, reason: "daily_done" });
  });
});

describe("waking hours and the day before", () => {
  it("starts and ends a planned reading inside waking hours; a Search now may come at any hour", () => {
    // 06:30 local, before the window opens at 08:00.
    const dawn = input("2026-12-10T04:30:00Z");
    expect(decide(settings, dawn, "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    expect(decide(settings, dawn, "search_now")).toMatchObject({ allowed: true, pace: { maxSeconds: 1_800 } });
    // 19:40 local: 20 minutes of the window are left, and the reading gets no more.
    expect(decide(settings, input("2026-12-10T17:40:00Z"), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_200 } });
    // 19:57 local: too little left to read anything.
    expect(decide(settings, input("2026-12-10T17:57:00Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    expect(decide(settings, input("2026-12-10T18:00:00Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    expect(decide(settings, input("2026-12-10T21:30:00Z"), "search_now")).toMatchObject({ allowed: true });
  });

  it("counts what is left of waking hours to the second, and by the real clock on the day it changes", () => {
    // 19:54:59 local leaves 301 seconds; 19:55:59 leaves 241, under the shortest reading.
    expect(decide(settings, input("2026-12-10T17:54:59Z"), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 301 } });
    expect(decide(settings, input("2026-12-10T17:55:59Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    // 29 March 2026, hours set to 00:00-03:30: at 02:50 the wall clock seems to
    // leave 40 minutes, but it jumps from 03:00 to 04:00, so ten minutes are left.
    const night = { ...settings, windowStartMinute: 0, windowEndMinute: 210 };
    expect(decide(night, input("2026-03-29T00:50:00Z"), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 600 } });
    expect(decide(night, input("2026-03-29T00:56:00Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    expect(decide(night, input("2026-03-29T01:00:00Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    // The day the clocks go back, hours 08:00-20:00 are an ordinary twelve hours.
    expect(decide(settings, input("2026-10-25T17:40:00Z"), "planned")).toMatchObject({ allowed: true, pace: { maxSeconds: 1_200 } });
  });

  it("goes by what the owner's clock shows in an hour it shows twice", () => {
    // New York, 1 November 2026: the clock goes back from 02:00 to 01:00 at 06:00 UTC.
    const newYork = "America/New_York";
    const night = { ...settings, windowStartMinute: 90, windowEndMinute: 180 };
    const local = (now: string) => input(now, { timeZone: newYork });
    // 05:40 UTC is the first 01:40: inside. The hours end twenty minutes later, when the clock goes back to 01:00.
    expect(wakingHoursEnd(night, local("2026-11-01T05:40:00Z"))).toEqual(at("2026-11-01T06:00:00Z"));
    expect(decide(night, local("2026-11-01T05:40:00Z"), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_200 } });
    // 06:05 UTC is 01:05 for the second time: before 01:30, so outside.
    expect(wakingHoursEnd(night, local("2026-11-01T06:05:00Z"))).toBeNull();
    expect(decide(night, local("2026-11-01T06:05:00Z"), "planned")).toEqual({ allowed: false, reason: "outside_hours" });
    // 06:40 UTC is the second 01:40: inside again, until 03:00, which is 08:00 UTC.
    expect(wakingHoursEnd(night, local("2026-11-01T06:40:00Z"))).toEqual(at("2026-11-01T08:00:00Z"));
    expect(decide(night, local("2026-11-01T06:40:00Z"), "planned")).toMatchObject({ allowed: true, pace: { maxSeconds: 1_800 } });
    expect(decide(night, local("2026-11-01T07:50:00Z"), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 600 } });
    expect(wakingHoursEnd(night, local("2026-11-01T08:00:00Z"))).toBeNull();
    // An ordinary day: the end is the end the settings name.
    expect(wakingHoursEnd(settings, input("2026-12-10T17:40:00Z"))).toEqual(at("2026-12-10T18:00:00Z"));
    expect(wakingHoursEnd(settings, input("2026-12-10T04:30:00Z"))).toBeNull();
  });

  it("fixes the moment a reading must have ended when it is granted", () => {
    // A planned reading at 19:55 local has five minutes: it ends with the waking hours, whenever the worker starts.
    const late = linkedinReadDecision(settings, input("2026-12-10T17:55:00Z"), "planned");
    expect(late).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 300, deadlineAt: "2026-12-10T18:00:00.000Z" } });
    // A Search now has its full half hour from the grant.
    const pressed = linkedinReadDecision(settings, input("2026-12-10T21:30:00Z"), "search_now");
    expect(pressed).toMatchObject({ allowed: true, pace: { maxSeconds: 1_800, deadlineAt: "2026-12-10T22:00:00.000Z" } });
  });

  it("holds the gap across midnight", () => {
    // Yesterday's last reading ended at 23:40 local (a Search now); the gap runs to 02:40.
    const lateYesterday = sitting("2026-12-09T21:20:00Z", 20);
    const soonAfter = input("2026-12-09T23:00:00Z", { lastBeforeToday: lateYesterday });
    expect(localDay(soonAfter.now, zone)).toBe("2026-12-10");
    expect(decide(settings, soonAfter, "search_now")).toEqual({ allowed: false, reason: "read_recently", hours: 3 });
    expect(decide(settings, input("2026-12-10T00:45:00Z", { lastBeforeToday: lateYesterday }), "search_now")).toMatchObject({ allowed: true, pace: { maxJobPages: 20 } });
    // Yesterday's reading does not count against today's allowance.
    expect(decide(settings, input("2026-12-10T08:00:00Z", { lastBeforeToday: lateYesterday }), "planned")).toEqual({ allowed: true, pace: { maxResultPages: 10, maxJobPages: 20, maxSeconds: 1_800 } });
  });
});

describe("when the next planned reading starts", () => {

  it("draws a time inside waking hours, leaving room for the sitting to end inside them", () => {
    // 04:00 local: today's window is still ahead. Window 08:00 to 20:00, last start 19:30.
    const early = input("2026-12-10T02:00:00Z");
    expect(helsinki(nextLinkedinReadTime(settings, early, draws(0)))).toBe("10/12/2026, 08:00");
    // A draw is to the millisecond and never lands after the last start (19:30:00.000).
    const last = nextLinkedinReadTime(settings, early, draws(0.999_999_9));
    expect(helsinki(last)).toBe("10/12/2026, 19:29");
    expect(last.getTime()).toBeGreaterThan(at("2026-12-10T17:29:59Z").getTime());
    expect(last.getTime()).toBeLessThanOrEqual(at("2026-12-10T17:30:00Z").getTime());
    expect(nextLinkedinReadTime(settings, early, draws(1)).getTime()).toBeLessThanOrEqual(at("2026-12-10T17:30:00Z").getTime());
    expect(nextLinkedinReadTime(settings, early, draws(-1)).toISOString()).toBe("2026-12-10T06:00:00.000Z");
    expect(nextLinkedinReadTime(settings, early, draws(Number.NaN)).toISOString()).toBe("2026-12-10T06:00:00.000Z");
    expect(helsinki(nextLinkedinReadTime(settings, early, draws(0.5)))).toBe("10/12/2026, 13:45");
  });

  it("starts at a different time each day", () => {
    const starts = new Set<string>();
    let seed = 12_345;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
    for (let day = 1; day <= 28; day += 1) {
      const midnight = at(`2026-11-${String(day).padStart(2, "0")}T22:30:00Z`);
      const next = nextLinkedinReadTime(settings, input(midnight.toISOString()), random);
      const local = helsinki(next);
      const [hour, minute] = local.slice(-5).split(":").map(Number);
      expect(hour * 60 + minute).toBeGreaterThanOrEqual(480);
      expect(hour * 60 + minute).toBeLessThanOrEqual(1_170);
      expect(localDay(next, zone)).toBe(localDay(new Date(midnight.getTime() + 3 * 3_600_000), zone));
      starts.add(local.slice(-5));
    }
    expect(starts.size).toBeGreaterThanOrEqual(26);
  });

  it("uses what is left of today when the window has already begun, and tomorrow when it has passed", () => {
    // 15:00 local: between now and 19:30.
    const afternoon = input("2026-12-10T13:00:00Z");
    expect(helsinki(nextLinkedinReadTime(settings, afternoon, draws(0)))).toBe("10/12/2026, 15:00");
    expect(helsinki(nextLinkedinReadTime(settings, afternoon, draws(0.999_999_9)))).toBe("10/12/2026, 19:29");
    // 19:45 local: too late for a sitting to end inside the window.
    const evening = input("2026-12-10T17:45:00Z");
    expect(helsinki(nextLinkedinReadTime(settings, evening, draws(0)))).toBe("11/12/2026, 08:00");
    expect(helsinki(nextLinkedinReadTime(settings, evening, draws(0.5)))).toBe("11/12/2026, 13:45");
  });

  it("puts a second sitting soon after the gap when the first left work, and otherwise waits for tomorrow", () => {
    // First sitting 09:00 to 09:20 local; the gap ends at 12:20.
    const workLeft = input("2026-12-10T07:25:00Z", { today: [sitting("2026-12-10T07:00:00Z", 20, { leftJobPages: 9 })] });
    expect(helsinki(nextLinkedinReadTime(settings, workLeft, draws(0)))).toBe("10/12/2026, 12:20");
    expect(helsinki(nextLinkedinReadTime(settings, workLeft, draws(0.999_999_9)))).toBe("10/12/2026, 13:49");
    const done = input("2026-12-10T07:25:00Z", { today: [sitting("2026-12-10T07:00:00Z", 20)] });
    expect(helsinki(nextLinkedinReadTime(settings, done, draws(0.5)))).toBe("11/12/2026, 13:45");
    // A first sitting late in the day leaves no room for a second inside the window.
    const late = input("2026-12-10T16:00:00Z", { today: [sitting("2026-12-10T15:30:00Z", 25, { leftJobPages: 9 })] });
    expect(helsinki(nextLinkedinReadTime(settings, late, draws(0)))).toBe("11/12/2026, 08:00");
    // After a refusal or slow answers there is no second sitting.
    const backedOff = input("2026-12-10T07:25:00Z", { today: [sitting("2026-12-10T07:00:00Z", 6, { stopReason: "source_backoff", leftJobPages: 9 })] });
    expect(helsinki(nextLinkedinReadTime(settings, backedOff, draws(0)))).toBe("11/12/2026, 08:00");
  });

  it("passes over the days the search schedule does not run", () => {
    // The 12th and 13th of December 2026 are a Saturday and a Sunday.
    const weekdays = (day: string) => !["2026-12-12", "2026-12-13"].includes(day);
    const friday = input("2026-12-11T17:45:00Z");
    expect(helsinki(nextLinkedinReadTime(settings, friday, draws(0.5), weekdays))).toBe("14/12/2026, 13:45");
    const saturday = input("2026-12-12T08:00:00Z");
    expect(helsinki(nextLinkedinReadTime(settings, saturday, draws(0), weekdays))).toBe("14/12/2026, 08:00");
    // With every day allowed the same moments give the next morning and the same day.
    expect(helsinki(nextLinkedinReadTime(settings, friday, draws(0.5)))).toBe("12/12/2026, 13:45");
    expect(helsinki(nextLinkedinReadTime(settings, saturday, draws(0)))).toBe("12/12/2026, 10:00");
    // A schedule that allows no day at all still returns a time, never a loop.
    expect(nextLinkedinReadTime(settings, saturday, draws(0), () => false)).toBeInstanceOf(Date);
  });

  it("starts the morning after a late reading only once the gap has passed", () => {
    // With a 12-hour gap, yesterday's reading that ended at 21:00 local holds the next one until 09:00.
    const longGap = { ...settings, sittingGapSeconds: 12 * 3_600 };
    const morning = input("2026-12-10T02:00:00Z", { lastBeforeToday: sitting("2026-12-09T18:40:00Z", 20) });
    expect(helsinki(nextLinkedinReadTime(longGap, morning, draws(0)))).toBe("10/12/2026, 09:00");
    expect(helsinki(nextLinkedinReadTime(settings, morning, draws(0)))).toBe("10/12/2026, 08:00");
  });

  it("passes over a day the schedule skips when the gap runs past the next day's hours", () => {
    // Waking hours of 06:00 to 11:00 and a 12-hour gap: a Search now that ended
    // at 23:00 local on Thursday the 10th holds the next reading until 11:00 on
    // Friday, after Friday's last start. The weekend is not on the schedule.
    const shortDay = { ...settings, sittingGapSeconds: 12 * 3_600, windowStartMinute: 6 * 60, windowEndMinute: 11 * 60 };
    const weekdays = (day: string) => !["2026-12-12", "2026-12-13"].includes(day);
    const late = input("2026-12-10T21:05:00Z", { today: [sitting("2026-12-10T20:40:00Z", 20)] });
    expect(helsinki(nextLinkedinReadTime(shortDay, late, draws(0), weekdays))).toBe("14/12/2026, 06:00");
    expect(helsinki(nextLinkedinReadTime(shortDay, late, draws(0)))).toBe("12/12/2026, 06:00");
  });

  it("plans the next day's reading after a profile that is still being saved", () => {
    // Waking hours of 00:00 to 01:00 UTC. A sign-in just before midnight is
    // still saving its profile until 00:01:30: the first moment it allows.
    const midnight = { ...settings, windowStartMinute: 0, windowEndMinute: 60 };
    const saving = input("2026-12-10T23:59:40Z", { timeZone: "UTC", profileSaveUntil: at("2026-12-11T00:01:30Z") });
    expect(nextLinkedinReadTime(midnight, saving, draws(0)).toISOString()).toBe("2026-12-11T00:01:30.000Z");
    expect(nextLinkedinReadTime(midnight, saving, draws(0.999_999_9)).getTime()).toBeLessThanOrEqual(at("2026-12-11T00:30:00Z").getTime());
  });

  it("waits for a rest to end before the next reading", () => {
    // The rest ends at 16:00 local on the 13th.
    const resting = input("2026-12-10T09:00:00Z", { restUntil: at("2026-12-13T14:00:00Z"), restCause: "check", today: [sitting("2026-12-10T07:00:00Z", 5, { stopReason: "authentication_required" })] });
    expect(helsinki(nextLinkedinReadTime(settings, resting, draws(0)))).toBe("13/12/2026, 16:00");
    expect(helsinki(nextLinkedinReadTime(settings, resting, draws(0.999_999_9)))).toBe("13/12/2026, 19:29");
    // A rest that ends in the night is followed by a reading the next morning or later.
    const night = input("2026-12-10T09:00:00Z", { restUntil: at("2026-12-13T21:00:00Z"), restCause: "refused" });
    expect(helsinki(nextLinkedinReadTime(settings, night, draws(0)))).toBe("14/12/2026, 08:00");
  });

  it("plans nothing more in a month whose spending ceiling is reached", () => {
    const spent = input("2026-12-10T09:00:00Z", { monthSpentUsd: 15.2, today: [sitting("2026-12-10T07:00:00Z", 20, { leftJobPages: 12 })] });
    expect(helsinki(nextLinkedinReadTime(settings, spent, draws(0)))).toBe("01/01/2027, 08:00");
    expect(helsinki(nextLinkedinReadTime(settings, spent, draws(0.999_999_9)))).toBe("01/01/2027, 19:29");
    // The first day of the new month that the schedule runs.
    expect(helsinki(nextLinkedinReadTime(settings, spent, draws(0), (day) => day !== "2027-01-01"))).toBe("02/01/2027, 08:00");
    // A rest that runs into the new month is still kept.
    const resting = { ...spent, restUntil: at("2027-01-03T21:00:00Z"), restCause: "check" };
    expect(helsinki(nextLinkedinReadTime(settings, resting, draws(0)))).toBe("04/01/2027, 08:00");
    expect(helsinki(nextLinkedinReadTime(settings, { ...resting, restUntil: at("2027-01-03T10:00:00Z") }, draws(0)))).toBe("03/01/2027, 12:00");
    // With no ceiling the same day gets its second reading, soon after the gap.
    expect(helsinki(nextLinkedinReadTime({ ...settings, monthlyUsd: null }, spent, draws(0)))).toBe("10/12/2026, 12:20");
  });
});

describe("rests", () => {
  const now = at("2026-12-10T09:00:00Z");
  const days = (rest: { until: Date } | null) => rest ? (rest.until.getTime() - now.getTime()) / 86_400_000 : null;

  it("rests longer after each check in the last 30 days, starting when the owner signs in again", () => {
    expect(restAfterSignIn(settings, "challenge", 1, now)).toEqual({ until: at("2026-12-13T09:00:00Z"), cause: "check" });
    expect(days(restAfterSignIn(settings, "challenge", 2, now))).toBe(7);
    expect(days(restAfterSignIn(settings, "different_account", 3, now))).toBe(14);
    expect(days(restAfterSignIn(settings, "challenge", 9, now))).toBe(14);
    expect(days(restAfterSignIn(settings, "challenge", 0, now))).toBe(3);
  });

  it("rests one day after a plain sign-out and not at all after an untroubled sign-in", () => {
    expect(restAfterSignIn(settings, "signed_out", 0, now)).toEqual({ until: at("2026-12-11T09:00:00Z"), cause: "signed_out" });
    expect(restAfterSignIn(settings, null, 0, now)).toBeNull();
    expect(restAfterSignIn(settings, "slow", 2, now)).toBeNull();
    expect(restAfterSignIn({ ...settings, restDaysAfterSignOut: 0 }, "signed_out", 0, now)).toBeNull();
  });

  it("rests two days after a refusal", () => {
    expect(restAfterRefusal(settings, now)).toEqual({ until: at("2026-12-12T09:00:00Z"), cause: "refused" });
    expect(restAfterRefusal({ ...settings, restDaysAfterRefusal: 0 }, now)).toBeNull();
  });
});

describe("the record kept for each sitting", () => {
  const pace = {
    schemaVersion: 1, resultPages: 4, jobPages: 9, jobsFromList: 7, jobsByAddress: 2, seconds: 1_044,
    allowance: { resultPages: 10, jobPages: 20, seconds: 1_800 }, stopReason: "source_backoff", trouble: "slow",
    left: { jobPages: 31, searches: 2 }, responses: { pages: 13, slow: 2, refused: 0, errors: 0 },
    gaps: { count: 12, totalSeconds: 30.4, minSeconds: 0.9, maxSeconds: 6.1 }, longPauses: { count: 1, totalSeconds: 97.5, skipped: 0 },
    onPage: { commands: 13, waits: { count: 210, totalMs: 402_000, minMs: 80, maxMs: 9_400 }, wheelNotches: 240, pointerMoves: 610, clicks: 9, accountMenus: 1, pageText: "must not be kept" },
    connection: { mode: "managed", country: "ZZ", addressTag: "0123456789ab", addressStable: true, exitIp: "203.0.113.7" },
    browser: { timeZone: "Etc/UTC", languages: ["en-GB", "en", "<script>"], window: { width: 1_440, height: 900 }, userAgent: "must not be kept" },
    startSeconds: 7.4, accountName: "Alex Example", url: "https://www.linkedin.com/jobs/view/100000001/",
  };

  it("keeps the numbers the ticket asks for", () => {
    const kept = sittingRecord(pace);
    expect(kept).toMatchObject({ resultPages: 4, jobPages: 9, seconds: 1_044, stopReason: "source_backoff", trouble: "slow", leftJobPages: 31, leftSearches: 2, connectionCountry: "zz" });
    expect(kept?.record).toMatchObject({
      jobsFromList: 7, jobsByAddress: 2, allowance: { resultPages: 10, jobPages: 20, seconds: 1_800 },
      gaps: { count: 12, totalSeconds: 30.4, minSeconds: 0.9, maxSeconds: 6.1 }, longPauses: { count: 1, totalSeconds: 97.5, skipped: 0 },
      responses: { pages: 13, slow: 2, refused: 0, errors: 0 },
      // How often the account menu was opened: once in a reading is the quiet case.
      onPage: { commands: 13, wheelNotches: 240, pointerMoves: 610, clicks: 9, accountMenus: 1 },
      connection: { mode: "managed", country: "zz", addressStable: true },
      browser: { timeZone: "Etc/UTC", languages: ["en-GB", "en"], window: { width: 1_440, height: 900 } },
      startSeconds: 7.4,
    });
  });

  it("drops everything that is not one of those numbers, whatever the worker sent", () => {
    const text = JSON.stringify(sittingRecord(pace));
    for (const leaked of ["must not be kept", "Alex Example", "linkedin.com", "203.0.113.7", "0123456789ab", "<script>", "userAgent", "pageText"]) expect(text).not.toContain(leaked);
  });

  it("refuses a record it does not understand and tolerates missing parts", () => {
    expect(sittingRecord(null)).toBeNull();
    expect(sittingRecord({ ...pace, schemaVersion: 2 })).toBeNull();
    expect(sittingRecord("fast")).toBeNull();
    expect(sittingRecord({ schemaVersion: 1, stopReason: "made up", trouble: "curious", resultPages: -1, left: null, connection: null })).toMatchObject({
      stopReason: "not_reported", trouble: null, resultPages: null, jobPages: null, leftJobPages: null, connectionCountry: null,
    });
  });

  it("keeps only values that are what they claim to be", () => {
    const odd = sittingRecord({
      ...pace,
      connection: { mode: "Alex Example", country: "Alex", addressStable: "yes" },
      browser: { timeZone: "Alex Example/Home", languages: ["en-GB", "Alex Example", "en-Alex", "zz-private", "EN", "en-gb", "fi"], window: { width: 1_440, height: "900" } },
      trouble: "Alex Example", attempt: "2", trafficMb: "lots", costUsd: -1,
    });
    // The reading ended at a back-off, and the trouble it names is no known word:
    // the text is dropped and the back-off counts as the worst of its kind.
    expect(odd).toMatchObject({ connectionCountry: null, stopReason: "source_backoff", trouble: "refused", attempt: null, trafficMb: null, costUsd: null });
    expect(odd?.record.connection).toEqual({ mode: null, country: null, addressStable: null, held: null });
    expect(odd?.record.browser).toEqual({ timeZone: null, languages: ["en-GB", "fi"], window: { width: 1_440 } });
    expect(JSON.stringify(odd)).not.toContain("Alex");
  });

  it("stores a reading with its attempt and what its browser cost, and nothing else the worker wrote", () => {
    const usage = { id: "00000000-0000-4000-8000-000000000001", status: "stopped", browserCost: "0.0140", proxyCost: "0.0491", proxyUsedMb: "9.8123", liveUrl: "https://live.example/secret" };
    const stored = storedPace({ pace, browser_usage: usage, status: "partial" }, 2);
    expect(stored).toMatchObject({ schemaVersion: 1, attempt: 2, resultPages: 4, jobPages: 9, seconds: 1_044, stopReason: "source_backoff", trouble: "slow", trafficMb: 9.812, costUsd: 0.0631 });
    for (const leaked of ["must not be kept", "Alex Example", "linkedin.com", "203.0.113.7", "0123456789ab", "live.example"]) expect(JSON.stringify(stored)).not.toContain(leaked);
    expect(storedPace({ pace: { ...pace, schemaVersion: 2 } }, 1)).toBeNull();
    expect(storedPace({ status: "succeeded" }, 1)).toBeNull();
    // Reading the stored form again gives the same numbers.
    expect(sittingRecord(stored)).toMatchObject({ attempt: 2, resultPages: 4, leftJobPages: 31, leftSearches: 2, connectionCountry: "zz", trafficMb: 9.812, costUsd: 0.0631 });
  });

  it("knows a reading's cost only once the provider confirmed its browser stopped", () => {
    const hosted = { browserOpened: true, local: false };
    // The worker says no browser was started: nothing was spent.
    expect(readingCost({}, { browserOpened: false, local: false })).toEqual({ trafficMb: 0, costUsd: 0 });
    expect(readingCost(null, { browserOpened: false, local: false })).toEqual({ trafficMb: 0, costUsd: 0 });
    // The operator's own local browser costs nothing, whatever else is missing.
    expect(readingCost({}, { browserOpened: true, local: true })).toEqual({ trafficMb: 0, costUsd: 0 });
    expect(readingCost({ id: "b-1", status: "stopped", browserCost: 0.02, proxyCost: 0.05, proxyUsedMb: 10 }, hosted)).toEqual({ trafficMb: 10, costUsd: 0.07 });
    expect(readingCost({ id: "b-1", status: "running", browserCost: "0.02", proxyCost: "0.05", proxyUsedMb: "10" }, hosted)).toEqual({ trafficMb: null, costUsd: null });
    expect(readingCost({ id: "b-1", status: "stopped", browserCost: "0.02", proxyUsedMb: "10" }, hosted)).toEqual({ trafficMb: 10, costUsd: null });
    expect(readingCost({ id: "b-1", status: "stopped", browserCost: "free", proxyCost: "-1", proxyUsedMb: "1e9" }, hosted)).toEqual({ trafficMb: null, costUsd: null });
    // A hosted browser that was started and whose stop was never confirmed left
    // no figures: the cost is unknown, never nothing.
    expect(readingCost({}, hosted)).toEqual({ trafficMb: null, costUsd: null });
    expect(readingCost(null, hosted)).toEqual({ trafficMb: null, costUsd: null });
    // So is a reading whose worker did not say whether it started a browser.
    expect(readingCost({}, { browserOpened: null, local: false })).toEqual({ trafficMb: null, costUsd: null });
  });

  it("charges a reading whose browser's stop was not confirmed as unknown, and a local or browserless one as nothing", () => {
    const opened = { ...pace, browserOpened: true, browserClosed: false };
    expect(storedPace({ pace: opened, browser_usage: {}, status: "partial" }, 1)).toMatchObject({ browserOpened: true, browserClosed: false, trafficMb: null, costUsd: null });
    expect(storedPace({ pace: { ...pace, browserOpened: false, browserClosed: true }, browser_usage: {} }, 1)).toMatchObject({ trafficMb: 0, costUsd: 0 });
    expect(storedPace({ pace: { ...opened, browserClosed: true, connection: { mode: "local" } }, browser_usage: {} }, 1)).toMatchObject({ browserClosed: true, trafficMb: 0, costUsd: 0 });
    // Only true and false are words for it.
    expect(sittingRecord({ ...pace, browserOpened: "yes", browserClosed: 1 })).toMatchObject({ browserOpened: null, browserClosed: null });
  });

  it("keeps how the worker's last question to its reader ended, as one of its five words", () => {
    for (const word of ["not_needed", "clear", "trouble", "reader_gone", "unanswered"]) {
      expect(sittingRecord({ ...pace, finalCheck: word })?.record.finalCheck).toBe(word);
    }
    expect(sittingRecord({ ...pace, finalCheck: "Avery Example saw nothing" })?.record.finalCheck).toBeNull();
    expect(sittingRecord({ ...pace, finalCheck: ["clear"] })?.record.finalCheck).toBeNull();
    expect(sittingRecord(pace)?.record.finalCheck).toBeNull();
    // A reading the worker ended on an error of its own says so, and names no trouble.
    expect(sittingRecord({ ...pace, stopReason: "worker_error", trouble: null })).toMatchObject({ stopReason: "worker_error", trouble: null });
  });

  it("pairs how a reading ended with the trouble it met, and takes the careful reading when they do not fit", () => {
    expect(readingEnding("authentication_required", "different_account")).toEqual({ stopReason: "authentication_required", trouble: "different_account" });
    expect(readingEnding("source_backoff", "slow")).toEqual({ stopReason: "source_backoff", trouble: "slow" });
    expect(readingEnding("finished", null)).toEqual({ stopReason: "finished", trouble: null });
    // A stop with no trouble named, or one that does not belong to it, is the worst of its kind.
    expect(readingEnding("authentication_required", undefined)).toEqual({ stopReason: "authentication_required", trouble: "challenge" });
    expect(readingEnding("authentication_required", "slow")).toEqual({ stopReason: "authentication_required", trouble: "challenge" });
    expect(readingEnding("source_backoff", null)).toEqual({ stopReason: "source_backoff", trouble: "refused" });
    expect(readingEnding("source_backoff", "challenge")).toEqual({ stopReason: "source_backoff", trouble: "refused" });
    // A trouble named beside an untroubled ending makes the ending its kind of stop.
    expect(readingEnding("finished", "challenge")).toEqual({ stopReason: "authentication_required", trouble: "challenge" });
    expect(readingEnding("time_allowance", "errors")).toEqual({ stopReason: "source_backoff", trouble: "errors" });
    // Only a word is a word: a list holding one is not.
    expect(readingEnding("source_backoff", ["slow"])).toEqual({ stopReason: "source_backoff", trouble: "refused" });
    expect(readingEnding("finished", ["refused"])).toEqual({ stopReason: "finished", trouble: null });
    expect(readingEnding(["finished"], { trouble: "challenge" })).toEqual({ stopReason: "not_reported", trouble: null });
    expect(sittingRecord({ ...pace, stopReason: "finished", trouble: ["refused"] })).toMatchObject({ stopReason: "finished", trouble: null });
    expect(sittingRecord({ ...pace, stopReason: "authentication_required", trouble: ["challenge", "signed_out"] })?.record).toMatchObject({ stopReason: "authentication_required", trouble: "challenge" });
  });

  it("calls a reading doubtful when its last question got no answer or its connection did not hold", () => {
    const stored = (over: Record<string, unknown>) => sittingRecord({ ...pace, browserOpened: true, browserClosed: true, finalCheck: "clear", ...over })?.record;
    expect(readingInDoubt(stored({}))).toBe(false);
    expect(readingInDoubt(stored({ finalCheck: "trouble" }))).toBe(false);
    // The reader had ended, did not answer, or the worker did not say or said something else.
    for (const finalCheck of ["reader_gone", "unanswered", undefined, "all good", ["clear"]]) expect(readingInDoubt(stored({ finalCheck }))).toBe(true);
    // No browser, no reader to ask.
    expect(readingInDoubt(stored({ browserOpened: false, browserClosed: null, finalCheck: "not_needed" }))).toBe(false);
    expect(readingInDoubt(stored({ browserOpened: false, finalCheck: undefined }))).toBe(false);
    // The provider's last report contradicted the connection required; another address alone does not.
    const connection = { mode: "managed", country: "fi", addressStable: false };
    expect(stored({ connection: { ...connection, held: false } })?.connection).toEqual({ ...connection, held: false });
    expect(readingInDoubt(stored({ connection: { ...connection, held: false } }))).toBe(true);
    expect(readingInDoubt(stored({ connection: { ...connection, held: true } }))).toBe(false);
    expect(readingInDoubt(stored({ connection }))).toBe(false);
    expect(stored({ connection: { ...connection, held: "no" } })?.connection).toMatchObject({ held: null });
    // A reading with no record at all is counted elsewhere, as its whole allowance.
    expect(readingInDoubt(null)).toBe(false);
  });

  it("lets the worst trouble a reading met decide how it ended, and keeps a second one beside it", () => {
    // Worst first: a check or another account, a sign-out, a refusal, then slow answers or errors.
    expect(["challenge", "different_account", "signed_out", "refused", "slow", "errors", null, "something else"].map(troubleRank)).toEqual([4, 4, 3, 2, 1, 1, 0, 0]);
    // A check after a refusal is a check; the refusal is kept beside it, whichever of the worker's words holds which.
    const check = { stopReason: "authentication_required", trouble: "challenge", earlierTrouble: "refused" };
    expect(sittingRecord({ ...pace, ...check })).toMatchObject(check);
    expect(sittingRecord({ ...pace, ...check })?.record).toMatchObject(check);
    expect(sittingRecord({ ...pace, stopReason: "source_backoff", trouble: "refused", earlierTrouble: "challenge" })).toMatchObject(check);
    expect(sittingRecord({ ...pace, stopReason: "finished", trouble: null, earlierTrouble: "signed_out" })).toMatchObject({ stopReason: "authentication_required", trouble: "signed_out", earlierTrouble: null });
    // The same word twice, or something that is not a word, is no second trouble.
    expect(sittingRecord({ ...pace, stopReason: "source_backoff", trouble: "slow", earlierTrouble: "slow" })).toMatchObject({ trouble: "slow", earlierTrouble: null });
    expect(sittingRecord({ ...pace, stopReason: "source_backoff", trouble: "slow", earlierTrouble: ["refused"] })).toMatchObject({ trouble: "slow", earlierTrouble: null });
    expect(sittingRecord({ ...pace, stopReason: "finished", trouble: null })).toMatchObject({ trouble: null, earlierTrouble: null });
    // Beside the ending a refusal is kept before any other word, because its rest is its own.
    expect(troubleKeptBeside("challenge", ["slow", "refused", "signed_out"])).toBe("refused");
    expect(troubleKeptBeside("challenge", ["signed_out", null, "slow"])).toBe("signed_out");
    expect(troubleKeptBeside("refused", ["refused", undefined, "errors"])).toBe("errors");
    expect(troubleKeptBeside("refused", ["refused", "not a word"])).toBeNull();
  });

  it("keeps the check and the refusal from contradictory pairs in either order", () => {
    for (const [stopReason, trouble] of [["source_backoff", "challenge"], ["authentication_required", "refused"]]) {
      expect(sittingRecord({ schemaVersion: 1, stopReason, trouble })).toMatchObject({
        stopReason: "authentication_required", trouble: "challenge", earlierTrouble: "refused",
      });
    }
  });

  it("replaces every copy of the record a worker sends with the stored form", () => {
    const usage = { id: "00000000-0000-4000-8000-000000000001", status: "stopped", browserCost: "0.01", proxyCost: "0.02", proxyUsedMb: "4" };
    const collection = { pace, browser_usage: usage, status: "partial" };
    const shapes = [
      withStoredPace({ ...collection }, 3),
      withStoredPace({ status: "partial", linkedin_collection: collection, public_web: { status: "skipped" } }, 3),
      withStoredPace({ message: "Synthetic progress", linkedin_collection_result: collection, linkedin_collection: { attempt: 3, collected: true } }, 3),
    ];
    for (const shape of shapes) {
      for (const leaked of ["must not be kept", "Alex Example", "linkedin.com/jobs", "203.0.113.7", "0123456789ab"]) expect(JSON.stringify(shape)).not.toContain(leaked);
      // Everything beside the record is left as the worker sent it.
      expect(JSON.stringify(shape)).toContain("00000000-0000-4000-8000-000000000001");
    }
    expect(shapes[0]).toMatchObject({ status: "partial", pace: { attempt: 3, resultPages: 4, trafficMb: 4, costUsd: 0.03 } });
    expect(shapes[1]).toMatchObject({ public_web: { status: "skipped" }, linkedin_collection: { status: "partial", pace: { attempt: 3 } } });
    expect(shapes[2]).toMatchObject({ message: "Synthetic progress", linkedin_collection: { attempt: 3, collected: true }, linkedin_collection_result: { pace: { attempt: 3 } } });
    // A record the app cannot read is dropped, not kept as it came.
    expect(withStoredPace({ pace: { schemaVersion: 9, note: "must not be kept" }, status: "failed" }, 1)).toEqual({ status: "failed" });
    expect(withStoredPace({ linkedin_collection: { pace: "must not be kept", status: "failed" } }, 1)).toEqual({ linkedin_collection: { status: "failed" } });
    const plain = { message: "Synthetic progress" };
    expect(withStoredPace(plain, 1)).toBe(plain);
  });

  it("finds this attempt's record wherever a finished, mixed or failed search keeps it, and no other attempt's", () => {
    const collection = { pace, browser_usage: {} };
    expect(paceFromTask(withStoredPace({ ...collection }, 1), {}, 1)).toMatchObject({ attempt: 1, resultPages: 4, jobPages: 9, stopReason: "source_backoff", trouble: "slow" });
    expect(paceFromTask(withStoredPace({ linkedin_collection: collection, public_web: {} }, 2), {}, 2)).toMatchObject({ attempt: 2, seconds: 1_044 });
    expect(paceFromTask(null, withStoredPace({ linkedin_collection_result: collection }, 3), 3)).toMatchObject({ attempt: 3, leftJobPages: 31 });
    expect(paceFromTask({ status: "succeeded" }, { message: "Synthetic progress" }, 1)).toBeNull();
    // A retry that reports nothing does not inherit what the attempt before it reported.
    const earlier = withStoredPace({ linkedin_collection_result: collection }, 1);
    expect(paceFromTask(null, earlier, 2)).toBeNull();
    expect(paceFromTask(withStoredPace({ ...collection }, 1), earlier, 2)).toBeNull();
    // A record that was never stamped by the app belongs to no attempt.
    expect(paceFromTask({ pace }, { linkedin_collection_result: { pace } }, 1)).toBeNull();
    // The stamp is the app's. A record that comes in already stamped for another
    // attempt is that attempt's reading handed back, and is no reading of this one.
    expect(withStoredPace({ pace: { ...pace, attempt: 7 } }, 2)).toEqual({});
    expect(withStoredPace({ pace: { ...pace, attempt: 2 } }, 2)).toMatchObject({ pace: { attempt: 2, resultPages: 4 } });
  });

  it("does not credit a retry with the reading its checkpoint carried over from the attempt before", () => {
    const collection = { pace, browser_usage: {} };
    // Attempt one stored its reading in the checkpoint; a worker that is stopped
    // merges the checkpoint it was handed into the one it sends back.
    const first = withStoredPace({ linkedin_collection_result: collection, message: "Synthetic progress" }, 1);
    const echoed = withStoredPace({ ...first, shutdown: true }, 2);
    expect(echoed).toEqual({ linkedin_collection_result: { browser_usage: {} }, message: "Synthetic progress", shutdown: true });
    expect(paceFromTask(null, echoed, 2)).toBeNull();
    expect(storedPace(first.linkedin_collection_result, 2)).toBeNull();
    // What a new attempt is handed carries no reading at all.
    expect(withoutStoredPace(first)).toEqual({ linkedin_collection_result: { browser_usage: {} }, message: "Synthetic progress" });
    expect(withoutStoredPace({ pace, linkedin_collection: { pace, status: "partial" }, other: 1 })).toEqual({ linkedin_collection: { status: "partial" }, other: 1 });
    const plain = { message: "Synthetic progress" };
    expect(withoutStoredPace(plain)).toBe(plain);
  });
});
