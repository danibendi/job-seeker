import { describe, expect, it } from "vitest";
import { parseDecisionReceipt, reviewReasons } from "../src/lib/review";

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

describe("parseDecisionReceipt", () => {
  const receipt = {
    jobId: "00000003-0000-4000-8000-000000000001",
    feedbackId: null,
    historyIds: ["9f0c1a52-6a43-4d3e-9a51-1f1c3b5d6e7a"],
    prior: { status: "to_apply", triagedAt: "2026-11-29T09:00:00.000Z", statusChangedAt: "2026-11-29T09:00:00.000Z" },
    promptAnsweredAt: null,
  };

  it("accepts what a decision returned", () => expect(parseDecisionReceipt(JSON.stringify(receipt))).toEqual(receipt));

  it("rejects altered or malformed receipts", () => {
    for (const bad of ["not json", JSON.stringify({ ...receipt, prior: { ...receipt.prior, status: "hired" } }), JSON.stringify({ ...receipt, historyIds: ["x"] })]) {
      expect(() => parseDecisionReceipt(bad)).toThrow("can no longer be undone");
    }
  });
});
