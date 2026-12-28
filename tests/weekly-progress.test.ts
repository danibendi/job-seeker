import { describe, expect, it } from "vitest";
import { hasWeeklyProgress, recentWeekStarts, targetForWeek, weeklyProgress } from "../src/lib/weekly-progress";

describe("recentWeekStarts", () => {
  it("returns eight Mondays ending with the current local week", () => {
    expect(recentWeekStarts(new Date("2026-12-01T09:00:00Z"), "Europe/London")).toEqual([
      "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30",
    ]);
  });

  it("uses the workspace time zone at the week boundary", () => {
    // Sunday 23:30 in UTC is already Monday in Tokyo.
    const now = new Date("2026-11-29T23:30:00Z");
    expect(recentWeekStarts(now, "UTC").at(-1)).toBe("2026-11-23");
    expect(recentWeekStarts(now, "Asia/Tokyo").at(-1)).toBe("2026-11-30");
  });
});

describe("targetForWeek", () => {
  const targets = [
    { weekStart: "2026-09-07", applicationsTarget: 4 },
    { weekStart: "2026-09-14", applicationsTarget: 3 },
    { weekStart: "2026-11-30", applicationsTarget: 0 },
  ];

  it("carries the latest earlier target forward", () => {
    expect(targetForWeek(targets, "2026-09-14")).toBe(3);
    expect(targetForWeek(targets, "2026-10-12")).toBe(3);
  });

  it("has no target before the first one or once it is set to zero", () => {
    expect(targetForWeek(targets, "2026-08-31")).toBeNull();
    expect(targetForWeek(targets, "2026-11-30")).toBeNull();
  });
});

describe("weeklyProgress", () => {
  it("fills weeks without applications and hides a chart with nothing to show", () => {
    const weeks = weeklyProgress(["2026-11-23", "2026-11-30"], [], new Map([["2026-11-30", 2]]));
    expect(weeks).toEqual([
      { weekStart: "2026-11-23", actual: 0, target: null },
      { weekStart: "2026-11-30", actual: 2, target: null },
    ]);
    expect(hasWeeklyProgress(weeks)).toBe(true);
    expect(hasWeeklyProgress(weeklyProgress(["2026-11-30"], [], new Map()))).toBe(false);
  });
});
