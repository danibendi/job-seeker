import { describe, expect, it } from "vitest";
import { applyTailoring, blockRanges, hasRoleCopy, roleTailoringState, tailoringChangesIssue } from "../src/lib/cv-tailoring";
import { parseCvDocument } from "../src/lib/cv-document";

const cv = `# Alex Morgan

## Profile

Design programme leader running complex portfolios.

## Experience

- Cut decision lead time by 32%.
- Led design reviews.
- Led design reviews for research.`;

const change = (id: string, current: string, proposed: string) => ({ id, section: "Profile", current, proposed, rationale: "Fits the role." });

describe("tailoringChangesIssue", () => {
  it("accepts changes that quote unique, separate wording", () => {
    expect(tailoringChangesIssue(cv, [change("a", "running complex portfolios", "running three-country portfolios"), change("b", "Cut decision lead time by 32%.", "Cut decision lead time by 32% with quarterly planning.")])).toBeNull();
  });

  it("refuses wording that is missing, repeated, overlapping or unchanged", () => {
    expect(tailoringChangesIssue(cv, [change("a", "Ran a team of 40", "Led 40")])).toMatch(/not in the CV/);
    expect(tailoringChangesIssue(cv, [change("a", "Led design reviews", "Ran design reviews")])).toMatch(/appears 2 times/);
    expect(tailoringChangesIssue(cv, [change("a", "complex portfolios", "x"), change("b", "running complex", "y")])).toMatch(/overlap/);
    expect(tailoringChangesIssue(cv, [change("a", "Led design reviews.", "Led design reviews.")])).toMatch(/already has/);
    expect(tailoringChangesIssue(cv, [change("a", "Profile", "Summary"), change("a", "Experience", "Work")])).toMatch(/used twice/);
  });
});

describe("applyTailoring", () => {
  const changes = [
    { ...change("a", "running complex portfolios", "running three-country portfolios"), decision: "accepted" as const },
    { ...change("b", "Cut decision lead time by 32%.", "Cut lead time by 32%."), decision: "pending" as const },
    { ...change("c", "Led design reviews for research.", "Ran research reviews."), decision: "rejected" as const },
  ];

  it("puts only accepted wording into the role's copy", () => {
    const { contentMd } = applyTailoring(cv, changes);
    expect(contentMd).toContain("running three-country portfolios");
    expect(contentMd).toContain("Cut decision lead time by 32%.");
    expect(contentMd).toContain("Led design reviews for research.");
    expect(contentMd).not.toContain("complex portfolios");
  });

  it("highlights blocks by change id even after the wording changed", () => {
    const { contentMd, spans } = applyTailoring(cv, changes);
    const blocks = parseCvDocument(contentMd);
    const ranges = blockRanges(contentMd, blocks.map((block) => block.raw));
    const touched = (id: string) => blocks.filter((_, index) => {
      const span = spans.find((item) => item.id === id)!;
      const range = ranges[index];
      return range && span.start < range.end && span.end > range.start;
    }).map((block) => block.text);
    expect(touched("a")).toEqual(["Design programme leader running three-country portfolios."]);
    expect(touched("b")).toEqual(["Cut decision lead time by 32%."]);
  });

  it("locates a heading change so its block can be highlighted", () => {
    const heading = [{ ...change("h", "## Profile", "## Summary"), decision: "accepted" as const }];
    const { contentMd, spans } = applyTailoring(cv, heading);
    const blocks = parseCvDocument(contentMd);
    const ranges = blockRanges(contentMd, blocks.map((block) => block.raw));
    const index = blocks.findIndex((block) => block.kind === "section" && block.text === "Summary");
    expect(index).toBeGreaterThan(0);
    expect(spans[0].start).toBe(ranges[index]!.start);
  });

  it("leaves the copy untouched when nothing is accepted", () => {
    expect(applyTailoring(cv, changes.map((item) => ({ ...item, decision: "rejected" as const }))).contentMd).toBe(cv);
  });
});

describe("roleTailoringState", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 30, 9, minutes));
  const request = (id: string, status: string, minutes: number, payload: Record<string, unknown> = {}, updatedMinutes = minutes) => ({ id, status, purpose: "cv_tailoring", createdAt: at(minutes), updatedAt: at(updatedMinutes), payload, responseMd: null });
  const tailoring = (id: string, status: string, decisions: Array<"pending" | "accepted" | "rejected">) => ({ id, status, baseContentMd: cv, createdAt: at(5), changes: decisions.map((decision) => ({ decision })) });

  it("ignores ordinary questions, even ones that mention tailoring", () => {
    expect(roleTailoringState([{ ...request("q", "open", 1), purpose: "question" }], [])).toEqual({ kind: "idle", reason: null });
  });

  it("moves from working to review to the role's CV", () => {
    expect(roleTailoringState([request("r", "in_progress", 1)], [])).toEqual({ kind: "working", requestId: "r" });
    expect(roleTailoringState([request("r", "answered", 1)], [tailoring("t", "proposed", ["accepted", "pending"])])).toEqual({ kind: "review", tailoringId: "t" });
    expect(roleTailoringState([request("r", "answered", 1)], [tailoring("t", "reviewed", ["accepted", "rejected"])])).toEqual({ kind: "ready", tailoringId: "t" });
  });

  it("offers Tailor my CV again when every change was rejected or the proposal dismissed", () => {
    expect(roleTailoringState([request("r", "answered", 1)], [tailoring("t", "reviewed", ["rejected", "rejected"])])).toEqual({ kind: "idle", reason: null });
    expect(roleTailoringState([request("r", "answered", 1)], [tailoring("t", "dismissed", ["accepted", "pending"])])).toEqual({ kind: "idle", reason: null });
    expect(hasRoleCopy(tailoring("t", "dismissed", ["accepted"]))).toBe(false);
  });

  it("follows the latest activity, not the newest request, and ignores dismissed ones", () => {
    // An older request retried from Home finishes after a newer one was dismissed.
    expect(roleTailoringState([request("old", "answered", 1, { outcome: "no_changes", reason: "already fits" }, 9), request("new", "dismissed", 5)], []))
      .toEqual({ kind: "idle", reason: "already fits" });
    expect(roleTailoringState([request("old", "failed", 1), request("new", "dismissed", 5)], [])).toEqual({ kind: "failed", requestId: "old" });
  });

  it("trusts a published proposal that the proposal query has not seen yet", () => {
    expect(roleTailoringState([request("r", "answered", 1, { outcome: "proposed", tailoringId: "t-new" })], [])).toEqual({ kind: "review", tailoringId: "t-new" });
  });

  it("shows a failure and the reason when nothing needed changing", () => {
    expect(roleTailoringState([request("old", "answered", 1, { outcome: "no_changes", reason: "old" }), request("r", "failed", 2)], [])).toEqual({ kind: "failed", requestId: "r" });
    expect(roleTailoringState([request("r", "answered", 2, { outcome: "no_changes", reason: "your CV already leads with portfolio leadership" })], []))
      .toEqual({ kind: "idle", reason: "your CV already leads with portfolio leadership" });
  });
});
