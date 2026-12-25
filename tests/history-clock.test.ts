import { describe, expect, it } from "vitest";
import { latestTime, timeAfter } from "../src/lib/history-clock";
import { applyPromptOpen } from "../src/lib/review";

describe("timeAfter", () => {
  const now = new Date("2026-12-01T10:00:00.000Z");

  it("uses the clock when the latest entry is older, or there is none", () => {
    expect(timeAfter(new Date("2026-12-01T09:59:59.999Z"), now)).toBe(now);
    expect(timeAfter(null, now)).toBe(now);
    expect(timeAfter(undefined, now)).toBe(now);
  });

  it("dates an archive made at once after “Did you apply?” later than the Applied entry", () => {
    // Answering dates Applied one millisecond ahead of its own clock reading.
    const applied = new Date(now.getTime() + 1);
    // An archive whose clock reads the same millisecond as the answer did, or the one Applied is dated with.
    for (const clock of [now, applied]) {
      const archived = timeAfter(applied, clock);
      expect(archived.getTime()).toBeGreaterThan(applied.getTime());
      // Undo takes the latest entry by time: it must be the archive.
      const latest = [{ to: "applied", at: applied }, { to: "archived", at: archived }].sort((a, b) => b.at.getTime() - a.at.getTime())[0];
      expect(latest.to).toBe("archived");
    }
  });

  it("keeps a run of moves in the same millisecond in the order they were written", () => {
    const times: Date[] = [];
    for (let move = 0; move < 4; move += 1) times.push(timeAfter(times[times.length - 1], now));
    expect(times.map((time) => time.getTime() - now.getTime())).toEqual([0, 1, 2, 3]);
  });
});

describe("a decision after a posting was opened", () => {
  const opened = new Date("2026-12-01T10:00:00.000Z");
  const earlier = new Date("2026-12-01T09:00:00.000Z");

  it("takes the later of the latest entry and the opening", () => {
    expect(latestTime(earlier, opened)).toBe(opened);
    expect(latestTime(opened, earlier)).toBe(opened);
    expect(latestTime(null, opened, undefined)).toBe(opened);
    expect(latestTime(null, undefined)).toBeNull();
  });

  it("is dated after the opening when the clock still reads the opening's millisecond, so “Did you apply?” ends", () => {
    // Shortlist or Later right after the opening: the role's latest entry is older, the clock has not moved on.
    const decided = timeAfter(latestTime(earlier, opened), opened);
    expect(decided.getTime()).toBeGreaterThan(opened.getTime());
    const prompt = { openedAt: opened, answeredAt: null };
    expect(applyPromptOpen({ status: "sourced", statusChangedAt: earlier, triagedAt: decided }, prompt)).toBe(false);
    expect(applyPromptOpen({ status: "to_apply", statusChangedAt: decided, triagedAt: decided }, prompt)).toBe(false);
    // Dated with the clock alone, the same decision would have left the question open.
    expect(applyPromptOpen({ status: "sourced", statusChangedAt: earlier, triagedAt: opened }, prompt)).toBe(true);
  });
});
