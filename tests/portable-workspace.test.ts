import { describe, expect, it } from "vitest";
import { CANDIDATE_ID_MAX_LENGTH, CANDIDATE_ID_PATTERN, DEFAULT_WORKSPACE, normalizeWorkspaceInput } from "../src/lib/workspace-values";

describe("portable workspace identity", () => {
  it("normalizes a complete installation-owned identity", () => {
    expect(normalizeWorkspaceInput({
      candidateId: " Candidate_01 ",
      displayName: " Alex's Search ",
      ownerName: " Alex Morgan ",
      assistantLabel: " Scout ",
      locale: "en-GB",
      timeZone: "Europe/London",
    })).toEqual({
      candidateId: "candidate_01",
      displayName: "Alex's Search",
      ownerName: "Alex Morgan",
      assistantLabel: "Scout",
      locale: "en-GB",
      timeZone: "Europe/London",
    });
    expect(DEFAULT_WORKSPACE.onboardingCompletedAt).toBeNull();
  });

  it("rejects unsafe candidate IDs and invalid locale/time-zone values", () => {
    const valid = { candidateId: "candidate-01", displayName: "Search", ownerName: "Alex", assistantLabel: "Assistant", locale: "en", timeZone: "UTC" };
    expect(() => normalizeWorkspaceInput({ ...valid, candidateId: "../../shared" })).toThrow(/Candidate ID/);
    expect(() => normalizeWorkspaceInput({ ...valid, locale: "not a locale" })).toThrow(/Locale/);
    expect(() => normalizeWorkspaceInput({ ...valid, timeZone: "Local/Guess" })).toThrow(/time zone/);
  });
  it("gives the form's Candidate ID field the rule the server applies, in a pattern browsers accept", () => {
    // A browser checks `pattern` as this expression: anchored, with the "v" flag, which rejects what older flags let pass.
    const field = new RegExp(`^(?:${CANDIDATE_ID_PATTERN})$`, "v");
    const valid = { displayName: "Search", ownerName: "Alex", assistantLabel: "Assistant", locale: "en", timeZone: "UTC" };
    const serverAccepts = (candidateId: string) => { try { normalizeWorkspaceInput({ ...valid, candidateId }); return true; } catch { return false; } };
    // Already in saved form (lowercase, no spaces, within the length), so the server changes nothing before it checks.
    for (const id of ["a", "a1", "candidate-01", "a.b_c-9", "a".repeat(CANDIDATE_ID_MAX_LENGTH), "a-", "a.", "a_", "-a", ".a", "_a", "a/b", "a b", "é", ""]) {
      expect(field.test(id), JSON.stringify(id)).toBe(serverAccepts(id));
    }
    expect(field.test("candidate-01")).toBe(true);
    expect(field.test("candidate-01-")).toBe(false);
    expect(field.test("a".repeat(CANDIDATE_ID_MAX_LENGTH + 1))).toBe(false);
  });
});
