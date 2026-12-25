import { describe, expect, it } from "vitest";
import { readDecisionReceipt, signDecisionReceipt } from "../src/lib/decision-receipt";
import { applyPromptOpen, postingOpenedAt, reviewReasons } from "../src/lib/review";

const factor = (factor: string, weight: number, direction: "+" | "-") => ({ factor, weight, direction, note: "" });

describe("reviewReasons", () => {
  it("shows the best reason and the main concern", () => {
    expect(reviewReasons([
      factor("Design operations", 20, "+"),
      factor("Programme leadership", 35, "+"),
      factor("Commute", -5, "-"),
      factor("Location and work mode", -20, "-"),
    ])).toEqual([
      { direction: "+", factor: "Programme leadership" },
      { direction: "-", factor: "Location and work mode" },
    ]);
  });

  it("falls back to the two best reasons, or the two main concerns", () => {
    expect(reviewReasons([factor("A", 10, "+"), factor("B", 30, "+"), factor("C", 20, "+")]).map((item) => item.factor)).toEqual(["B", "C"]);
    expect(reviewReasons([factor("X", -10, "-"), factor("Y", -30, "-")]).map((item) => item.factor)).toEqual(["Y", "X"]);
    expect(reviewReasons([])).toEqual([]);
    expect(reviewReasons(null)).toEqual([]);
  });
});

describe("applyPromptOpen", () => {
  const opened = new Date("2026-11-29T10:00:00Z");
  const before = new Date("2026-11-29T09:00:00Z");
  const after = new Date("2026-11-29T11:00:00Z");
  const role = { status: "to_apply" as const, statusChangedAt: before, triagedAt: before };

  it("asks after an opening the owner has not answered", () => {
    expect(applyPromptOpen(role, { openedAt: opened, answeredAt: null })).toBe(true);
    expect(applyPromptOpen(role, { openedAt: opened, answeredAt: before })).toBe(true);
  });

  it("stops asking once answered, or once the role moved or was reviewed", () => {
    expect(applyPromptOpen(role, { openedAt: opened, answeredAt: after })).toBe(false);
    expect(applyPromptOpen({ ...role, statusChangedAt: after }, { openedAt: opened, answeredAt: null })).toBe(false);
    expect(applyPromptOpen({ status: "sourced", statusChangedAt: before, triagedAt: after }, { openedAt: opened, answeredAt: null })).toBe(false);
    expect(applyPromptOpen({ ...role, status: "irrelevant" }, { openedAt: opened, answeredAt: null })).toBe(false);
  });
});

describe("postingOpenedAt", () => {
  const now = new Date("2026-11-29T10:00:00.000Z");
  const earlier = new Date("2026-11-29T09:00:00.000Z");

  it("uses the clock when the role last moved, was reviewed and was answered before it", () => {
    expect(postingOpenedAt({ statusChangedAt: earlier, triagedAt: earlier }, earlier, now)).toEqual(now);
    expect(postingOpenedAt({ statusChangedAt: earlier, triagedAt: null }, null, now)).toEqual(now);
  });

  it("raises the question even when the role moved, was reviewed or was answered in the same millisecond or just ahead", () => {
    const ahead = new Date(now.getTime() + 2);
    for (const [job, answeredAt] of [
      [{ statusChangedAt: now, triagedAt: earlier }, null],
      [{ statusChangedAt: earlier, triagedAt: now }, null],
      [{ statusChangedAt: ahead, triagedAt: ahead }, null],
      [{ statusChangedAt: earlier, triagedAt: null }, now],
      [{ statusChangedAt: earlier, triagedAt: earlier }, ahead],
    ] as const) {
      const openedAt = postingOpenedAt(job, answeredAt, now);
      expect(applyPromptOpen({ status: "to_apply", ...job }, { openedAt, answeredAt })).toBe(true);
      // A whole millisecond later than each, so microseconds the database keeps cannot put the move or review after the opening.
      expect(openedAt.getTime()).toBeGreaterThan(Math.max(job.statusChangedAt.getTime(), job.triagedAt?.getTime() ?? 0, answeredAt?.getTime() ?? 0));
    }
  });
});

describe("decision receipts", () => {
  const state = { status: "to_apply" as const, triagedAt: "2026-11-29T09:00:00.000Z", statusChangedAt: "2026-11-29T09:00:00.000Z" };
  const receipt = {
    jobId: "00000003-0000-4000-8000-000000000001",
    feedbackId: null,
    historyIds: ["9f0c1a52-6a43-4d3e-9a51-1f1c3b5d6e7a"],
    prior: state,
    result: { ...state, status: "applied" as const },
    promptAnsweredAt: null,
  };

  it("round-trips a signed receipt", async () => {
    expect(await readDecisionReceipt(await signDecisionReceipt(receipt))).toEqual(receipt);
  });

  it("rejects altered or malformed receipts", async () => {
    const token = await signDecisionReceipt(receipt);
    const [header, , signature] = token.split(".");
    const forged = `${header}.${Buffer.from(JSON.stringify({ receipt: { ...receipt, prior: { ...state, status: "offer" } } })).toString("base64url")}.${signature}`;
    for (const bad of ["not a token", forged, JSON.stringify(receipt)]) {
      await expect(readDecisionReceipt(bad)).rejects.toThrow("can no longer be undone");
    }
  });
});
