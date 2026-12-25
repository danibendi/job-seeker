import { describe, expect, it } from "vitest";
import { timeAfter } from "../src/lib/history-clock";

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
