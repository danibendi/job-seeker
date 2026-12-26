import { afterEach, describe, expect, it, vi } from "vitest";
import { dropsTap, guardTap, rowsMoved, rowsShifted, SETTLE_MS, sparesRow } from "@/lib/tap-guard";

describe("a tap just after the rows moved", () => {
  it("is dropped for half a second, then counts again", () => {
    expect(dropsTap(1_000, 1_000, 1, false)).toBe(true);
    expect(dropsTap(1_000, 1_000 + SETTLE_MS - 1, 1, false)).toBe(true);
    expect(dropsTap(1_000, 1_000 + SETTLE_MS, 1, false)).toBe(false);
  });

  it("counts while nothing has moved yet", () => {
    expect(dropsTap(Number.NEGATIVE_INFINITY, 0, 1, false)).toBe(false);
  });

  it("always counts on the row she just decided, so Undo works at once", () => {
    expect(dropsTap(1_000, 1_100, 1, true)).toBe(false);
  });

  it("always counts from the keyboard", () => {
    expect(dropsTap(1_000, 1_100, 0, false)).toBe(false);
  });
});

describe("the row she just decided", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Whether a tap on `row` at `now` is dropped by the real guard. */
  function dropped(row: string, now: number) {
    vi.spyOn(performance, "now").mockReturnValue(now);
    let stopped = false;
    guardTap({ target: { closest: () => ({ dataset: { row } }) }, detail: 1, preventDefault: () => { stopped = true; }, stopPropagation: () => {} } as unknown as React.MouseEvent);
    return stopped;
  }

  function at(now: number, act: () => void) {
    vi.spyOn(performance, "now").mockReturnValue(now);
    act();
  }

  it("is spared for the half-second her decision started, and no other row is", () => {
    expect(sparesRow({ row: "review:b", at: 1_000 }, "review:b", 1_000 + SETTLE_MS - 1)).toBe(true);
    expect(sparesRow({ row: "review:b", at: 1_000 }, "review:b", 1_000 + SETTLE_MS)).toBe(false);
    expect(sparesRow({ row: "review:b", at: 1_000 }, "review:c", 1_100)).toBe(false);
    expect(sparesRow({ row: "review:b", at: 1_000 }, undefined, 1_100)).toBe(false);
    expect(sparesRow(null, "review:b", 1_100)).toBe(false);
  });

  it("takes a tap on its Undo at once, while a tap on the row that moved up waits", () => {
    at(10_000, () => rowsMoved("review:b"));
    expect(dropped("review:b", 10_050)).toBe(false);
    expect(dropped("review:c", 10_050)).toBe(true);
    expect(dropped("review:c", 10_000 + SETTLE_MS)).toBe(false);
  });

  it("waits like any other row when rows move again seconds later", () => {
    at(10_000, () => rowsMoved("review:b"));
    at(16_000, () => rowsShifted());
    expect(dropped("review:b", 16_050)).toBe(true);
    expect(dropped("review:b", 16_000 + SETTLE_MS)).toBe(false);
  });

  it("is not spared after an undo", () => {
    at(10_000, () => rowsMoved("review:b"));
    at(10_100, () => rowsMoved());
    expect(dropped("review:b", 10_150)).toBe(true);
  });
});
