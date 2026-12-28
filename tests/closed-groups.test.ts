import { describe, expect, it } from "vitest";
import { closedGroups } from "../src/lib/closed-groups";

describe("Closed, in the order shown", () => {
  const item = (id: string, status: string, movedRecently = false) => ({ id, job: { status }, movedRecently });
  const ids = (list: { id: string }[]) => list.map((entry) => entry.id);

  it("puts the roles a posting check moved in the past week first, then the ones it moved earlier, then her own", () => {
    const list = [item("passed-1", "irrelevant"), item("moved-old", "archived"), item("moved-new-1", "archived", true), item("rejected", "rejected"), item("moved-new-2", "archived", true)];
    const { recent, rest } = closedGroups(list);
    expect(ids(recent)).toEqual(["moved-new-1", "moved-new-2"]);
    expect(ids(rest)).toEqual(["moved-old", "passed-1", "rejected"]);
  });

  it("has no first group when a check moved nothing lately", () => {
    const { recent, rest } = closedGroups([item("passed", "irrelevant"), item("moved-old", "archived")]);
    expect(recent).toEqual([]);
    expect(ids(rest)).toEqual(["moved-old", "passed"]);
  });
});
