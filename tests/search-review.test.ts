import { describe, expect, it } from "vitest";
import {
  ReviewValidationError,
  applyReviewChanges,
  buildReviewChanges,
  describeReviewChange,
  normalizeReviewValue,
  parseReviewAnswers,
  reviewQuestionsSchema,
  reviewableSettings,
  type ReviewQuestion,
} from "../src/lib/search-review";
import { DEFAULT_SEARCH_SETTINGS, LIMITS } from "../src/lib/settings";

const settings = reviewableSettings({
  ...DEFAULT_SEARCH_SETTINGS,
  targetRoles: ["Design Program Manager", "Principal Service Designer"],
  minimumFitScore: 70,
  locations: [{ city: "London", country: "GB", radiusKm: 55 }, { city: "Amsterdam", country: "NL", radiusKm: 30 }],
  workModes: ["hybrid"],
  remote: { enabled: false, countries: [], searchLocations: [], includeWorldwide: false, includeUnspecified: false },
});

describe("search review proposals", () => {
  it("keeps only real changes and records the value each one replaces", () => {
    const changes = buildReviewChanges(settings, [
      { field: "targetRoles", value: ["Design Program Manager", "Product Operations Lead"], reason: "You want product operations." },
      { field: "minimumFitScore", value: 70, reason: "Unchanged." },
      { field: "locations", value: [{ city: "London", country: "GB", radiusKm: 55 }], reason: "No more Amsterdam." },
    ]);
    expect(changes.map((change) => [change.id, change.field])).toEqual([["c1", "targetRoles"], ["c2", "locations"]]);
    expect(changes[0].current).toEqual(["Design Program Manager", "Principal Service Designer"]);
  });

  it("refuses values the Settings forms would drop or reject", () => {
    expect(() => normalizeReviewValue("targetRoles", Array.from({ length: LIMITS.roles + 1 }, (_, index) => `Role ${index}`))).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("remoteCountries", ["United Kingdom"])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("locations", [{ city: "London", country: "gb", radiusKm: 55 }, { city: "", country: "NL" }])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("workModes", ["remote"])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("minimumFitScore", 73)).toThrow(/multiple of 5/);
    expect(() => normalizeReviewValue("targetRoles", ["Hybrid\u0000only"])).toThrow(/NUL/);
    expect(normalizeReviewValue("notesMd", String.raw`Mention the \u0000 escape`)).toBe(String.raw`Mention the \u0000 escape`);
    expect(normalizeReviewValue("locations", [{ city: "Leeds", country: "gb", radiusKm: 999 }])).toEqual([{ city: "Leeds", country: "GB", radiusKm: 500 }]);
  });

  it("refuses a proposal that together breaks the Where rules", () => {
    expect(() => buildReviewChanges(settings, [{ field: "locations", value: [], reason: "Remote only." }])).toThrow(/office location or allow remote/);
    expect(buildReviewChanges(settings, [
      { field: "locations", value: [], reason: "Remote only." },
      { field: "remoteEnabled", value: true, reason: "Remote only." },
      { field: "remoteSearchLocations", value: [{ city: "London", country: "GB" }], reason: "Remote only." },
    ])).toHaveLength(3);
  });

  it("treats Search-only changes like the Search tab when Where is not set up yet", () => {
    const fresh = reviewableSettings(DEFAULT_SEARCH_SETTINGS);
    const changes = buildReviewChanges(fresh, [{ field: "minimumFitScore", value: 65, reason: "Product operations roles score lower." }]);
    expect(applyReviewChanges(fresh, changes, ["c1"])).toMatchObject({ issue: null, settings: { minimumFitScore: 65 } });
    expect(() => buildReviewChanges(fresh, [{ field: "workModes", value: ["hybrid"], reason: "Hybrid only." }])).toThrow(/office location or allow remote/);
  });

  it("applies exactly the accepted subset and reports a subset the Where rules reject", () => {
    const changes = buildReviewChanges(settings, [
      { field: "targetRoles", value: ["Product Operations Lead"], reason: "New direction." },
      { field: "locations", value: [], reason: "Remote only." },
      { field: "remoteEnabled", value: true, reason: "Remote only." },
      { field: "remoteSearchLocations", value: [{ city: "London", country: "GB" }], reason: "Remote only." },
    ]);
    const applied = applyReviewChanges(settings, changes, ["c1"]);
    expect(applied.issue).toBeNull();
    expect(applied.settings).toEqual({ ...settings, targetRoles: ["Product Operations Lead"] });
    expect(applyReviewChanges(settings, changes, ["c2"]).issue).toMatch(/office location or allow remote/);
  });

  it("shows a reordered list as before and after instead of unchanged chips", () => {
    const [change] = buildReviewChanges(settings, [{ field: "targetRoles", value: ["Principal Service Designer", "Design Program Manager"], reason: "Order of priority." }]);
    expect(describeReviewChange(change)).toEqual({ kind: "text", from: "Design Program Manager, Principal Service Designer", to: "Principal Service Designer, Design Program Manager" });
    const [withAddition] = buildReviewChanges(settings, [{ field: "targetRoles", value: ["Principal Service Designer", "Design Program Manager", "Product Operations Lead"], reason: "New order and a new role." }]);
    expect(describeReviewChange(withAddition)).toEqual({ kind: "text", from: "Design Program Manager, Principal Service Designer", to: "Principal Service Designer, Design Program Manager, Product Operations Lead" });
    const [addedFirst] = buildReviewChanges(settings, [{ field: "targetRoles", value: ["Product Operations Lead", "Design Program Manager", "Principal Service Designer"], reason: "New role first." }]);
    expect(describeReviewChange(addedFirst)).toEqual({ kind: "text", from: "Design Program Manager, Principal Service Designer", to: "Product Operations Lead, Design Program Manager, Principal Service Designer" });
  });

  it("shows list changes as kept, removed and added values", () => {
    const [change] = buildReviewChanges(settings, [{ field: "targetRoles", value: ["Design Program Manager", "Product Operations Lead"], reason: "New direction." }]);
    expect(describeReviewChange(change)).toEqual({ kind: "list", chips: [
      { text: "Design Program Manager", tone: "keep" },
      { text: "Principal Service Designer", tone: "drop" },
      { text: "Product Operations Lead", tone: "add" },
    ] });
  });
});

describe("search review questions and answers", () => {
  const questions: ReviewQuestion[] = [
    { id: "roles", text: "Which roles should we search for?", choice: "many", options: ["Design Program Manager", "Product Operations Lead"] },
    { id: "agencies", text: "Include agencies and consultancies?", choice: "one", options: ["Yes", "No, in-house only"] },
    { id: "remote", text: "Where can remote roles be based?", choice: "many", options: ["United Kingdom", "Ireland"] },
  ];

  it("bounds the number of questions and their options", () => {
    expect(reviewQuestionsSchema.safeParse(questions).success).toBe(true);
    expect(reviewQuestionsSchema.safeParse(questions.slice(0, 2)).success).toBe(false);
    expect(reviewQuestionsSchema.safeParse([...questions.slice(0, 2), { ...questions[2], id: "roles" }]).success).toBe(false);
    expect(reviewQuestionsSchema.safeParse([...questions.slice(0, 2), { ...questions[2], id: "__proto__" }]).success).toBe(false);
  });

  it("keeps only offered options and refuses two picks for a single-choice question", () => {
    const answers = parseReviewAnswers(questions, { selections: { roles: ["Product Operations Lead", "Invented option"] }, notes: { agencies: "  Twice a week at most " }, anythingElse: "" });
    expect(answers.answers).toEqual([
      { questionId: "roles", selected: ["Product Operations Lead"], note: "" },
      { questionId: "agencies", selected: [], note: "Twice a week at most" },
    ]);
    expect(() => parseReviewAnswers(questions, { selections: { agencies: ["Yes", "No, in-house only"] }, notes: {}, anythingElse: "" })).toThrow(ReviewValidationError);
    expect(() => parseReviewAnswers(questions, { selections: {}, notes: {}, anythingElse: " " })).toThrow(/at least one/);
  });
});
