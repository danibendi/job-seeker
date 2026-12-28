import { describe, expect, it } from "vitest";
import {
  REVIEW_LIMITS,
  ReviewValidationError,
  applyReviewChanges,
  buildReviewChanges,
  closedReviewTaskIds,
  describeReviewChange,
  normalizeReviewValue,
  parseReviewAnswers,
  reviewQuestionsSchema,
  reviewableSettings,
  reviewableToPatch,
  storableOwnerText,
  type ReviewChange,
  type ReviewQuestion,
  type ReviewableSettings,
} from "../src/lib/search-review";
import { DEFAULT_SEARCH_SETTINGS, LIMITS, effectiveSearchPolicy } from "../src/lib/settings";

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

  it("gives a place proposed without a distance its current distance, or the Where tab's starting one", () => {
    const [change] = buildReviewChanges(settings, [
      { field: "locations", value: [{ city: "london", country: "gb" }, { city: "Amsterdam", country: "NL", radiusKm: 0 }, { city: "Bristol", country: "GB" }, { city: "Leeds", country: "GB", radiusKm: null }], reason: "You would also work in Bristol or Leeds." },
    ]);
    // London keeps its 55 km, a stated 0 km stays, and the new places get 30 km instead of 0.
    expect(change.proposed).toEqual([
      { city: "london", country: "GB", radiusKm: 55 },
      { city: "Amsterdam", country: "NL", radiusKm: 0 },
      { city: "Bristol", country: "GB", radiusKm: 30 },
      { city: "Leeds", country: "GB", radiusKm: 30 },
    ]);
    const shown = describeReviewChange(change);
    expect(shown.kind === "list" && shown.chips.filter((chip) => chip.tone === "add").map((chip) => chip.text)).toContain("Bristol, United Kingdom · 30 km");
  });

  it("keeps the current distance of a place whose proposed name is cut to the stored length", () => {
    const stored = "A".repeat(80);
    const current = reviewableSettings({ ...DEFAULT_SEARCH_SETTINGS, locations: [{ city: stored, country: "GB", radiusKm: 55 }], workModes: ["hybrid"] });
    // The advisor may send up to 120 characters; the stored city is its first 80, so this names the same place and changes nothing.
    expect(buildReviewChanges(current, [{ field: "locations", value: [{ city: `${stored}${"b".repeat(30)}`, country: "GB" }], reason: "No change to where you work." }])).toEqual([]);
  });

  it("refuses values the Settings forms would drop or reject", () => {
    expect(() => normalizeReviewValue("targetRoles", Array.from({ length: LIMITS.roles + 1 }, (_, index) => `Role ${index}`))).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("remoteCountries", ["United Kingdom"])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("locations", [{ city: "London", country: "gb", radiusKm: 55 }, { city: "", country: "NL" }])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("workModes", ["remote"])).toThrow(ReviewValidationError);
    expect(() => normalizeReviewValue("minimumFitScore", 73)).toThrow(/multiple of 5/);
    expect(() => normalizeReviewValue("targetRoles", ["Hybrid\u0000only"])).toThrow(/NUL/);
    expect(normalizeReviewValue("notesMd", String.raw`Mention the \u0000 escape`)).toBe(String.raw`Mention the \u0000 escape`);
    // Half of an emoji is what a JSON column refuses; a whole one, and the escape written out as text, are fine.
    expect(() => normalizeReviewValue("notesMd", "Prefers \uD83D teams")).toThrow(/half of a surrogate pair/);
    expect(() => normalizeReviewValue("targetRoles", ["Lead \uDE00"])).toThrow(/half of a surrogate pair/);
    expect(() => normalizeReviewValue("locations", [{ city: "Leeds\uDE00\uD83D", country: "GB" }])).toThrow(/half of a surrogate pair/);
    expect(normalizeReviewValue("notesMd", "Prefers \u{1F600} teams")).toBe("Prefers \u{1F600} teams");
    expect(normalizeReviewValue("notesMd", String.raw`Mention the \uD83D escape`)).toBe(String.raw`Mention the \uD83D escape`);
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

  it("names the places remote search uses now and refuses to empty the list", () => {
    // London is the office and Dublin the remote search place: clearing the list would silently search from London.
    const dublin = reviewableSettings({ ...DEFAULT_SEARCH_SETTINGS, locations: [{ city: "London", country: "GB", radiusKm: 55 }], workModes: ["hybrid"],
      remote: { enabled: true, countries: ["GB"], searchLocations: [{ city: "Dublin", country: "IE" }], includeWorldwide: false, includeUnspecified: false } });
    expect(() => buildReviewChanges(dublin, [{ field: "remoteSearchLocations", value: [], reason: "No more Dublin." }])).toThrow(/cannot be emptied.*office locations/);
    const [explicit] = buildReviewChanges(dublin, [{ field: "remoteSearchLocations", value: [{ city: "London", country: "GB" }], reason: "No more Dublin." }]);
    expect(describeReviewChange(explicit)).toEqual({ kind: "list", chips: [{ text: "Dublin, Ireland", tone: "drop" }, { text: "London, United Kingdom", tone: "add" }] });

    // With no place listed, the Where tab shows the office locations; the card shows the same value as now.
    const fallback = reviewableSettings({ ...DEFAULT_SEARCH_SETTINGS, locations: [{ city: "London", country: "GB", radiusKm: 55 }], workModes: ["hybrid"],
      remote: { enabled: true, countries: ["GB"], searchLocations: [], includeWorldwide: false, includeUnspecified: false } });
    const [moved] = buildReviewChanges(fallback, [{ field: "remoteSearchLocations", value: [{ city: "Dublin", country: "IE" }], reason: "You are moving to Dublin." }]);
    expect(moved.current).toEqual([{ city: "London", country: "GB" }]);
    expect(describeReviewChange(moved)).toEqual({ kind: "list", chips: [{ text: "London, United Kingdom", tone: "drop" }, { text: "Dublin, Ireland", tone: "add" }] });
    // Restating the stored empty list, or the places already in use, is no change.
    expect(buildReviewChanges(fallback, [{ field: "remoteSearchLocations", value: [], reason: "Unchanged." }])).toEqual([]);
    expect(buildReviewChanges(fallback, [{ field: "remoteSearchLocations", value: [{ city: "London", country: "GB" }], reason: "Unchanged." }])).toEqual([]);
  });

  describe("a remote list that names the places in use while the offices they come from change", () => {
    // London is the only office and, with no remote place listed, where remote search runs from.
    const london = reviewableSettings({ ...DEFAULT_SEARCH_SETTINGS, locations: [{ city: "London", country: "GB", radiusKm: 55 }], workModes: ["hybrid"],
      remote: { enabled: true, countries: ["GB"], searchLocations: [], includeWorldwide: false, includeUnspecified: false } });
    const londonPlace = { city: "London", country: "GB" };
    const dublinOffice = { city: "Dublin", country: "IE", radiusKm: 30 };
    const keepLondon = { field: "remoteSearchLocations" as const, value: [londonPlace], reason: "Remote roles stay London-based." };
    const noOffice = { field: "locations" as const, value: [], reason: "Remote only." };
    const toDublin = { field: "locations" as const, value: [dublinOffice], reason: "The office moves to Dublin." };
    type Proposed = Parameters<typeof buildReviewChanges>[1][number];
    const orders: Array<[string, (office: Proposed) => Proposed[]]> = [
      ["remote field first", (office) => [keepLondon, office]],
      ["office field first", (office) => [office, keepLondon]],
    ];
    const idOf = (changes: ReviewChange[], field: ReviewChange["field"]) => changes.find((change) => change.field === field)!.id;
    /** The places the search itself would use for remote roles. */
    const searchedFrom = (applied: ReviewableSettings) => effectiveSearchPolicy({ ...DEFAULT_SEARCH_SETTINGS, ...reviewableToPatch(applied) }).remote.searchLocations.map((place) => place.city);

    it.each(orders)("keeps the list when the proposal removes every office (%s)", (_order, inOrder) => {
      const changes = buildReviewChanges(london, inOrder(noOffice));
      expect(changes.map((change) => change.field).sort()).toEqual(["locations", "remoteSearchLocations"]);
      const office = idOf(changes, "locations");
      const remote = idOf(changes, "remoteSearchLocations");
      const kept = changes.find((change) => change.id === remote)!;
      expect(kept).toMatchObject({ current: [londonPlace], proposed: [londonPlace] });
      expect(describeReviewChange(kept)).toEqual({ kind: "list", chips: [{ text: "London, United Kingdom", tone: "keep" }] });

      const both = applyReviewChanges(london, changes, [office, remote]);
      expect(both).toMatchObject({ issue: null, settings: { locations: [], remote: { enabled: true, searchLocations: [londonPlace] } } });
      expect(searchedFrom(both.settings)).toEqual(["London"]);
      // Without the office change the list is still saved as proposed.
      const remoteOnly = applyReviewChanges(london, changes, [remote]);
      expect(remoteOnly).toMatchObject({ issue: null, settings: { locations: london.locations, remote: { searchLocations: [londonPlace] } } });
      expect(searchedFrom(remoteOnly.settings)).toEqual(["London"]);
      // The office change alone would leave remote search nowhere to run from, so nothing is applied.
      expect(applyReviewChanges(london, changes, [office]).issue).toBe("Add a remote search location");
    });

    it.each(orders)("keeps the list when the proposal moves the office (%s)", (_order, inOrder) => {
      const changes = buildReviewChanges(london, inOrder(toDublin));
      expect(changes.map((change) => change.field).sort()).toEqual(["locations", "remoteSearchLocations"]);
      const office = idOf(changes, "locations");
      const remote = idOf(changes, "remoteSearchLocations");
      expect(changes.find((change) => change.id === remote)).toMatchObject({ current: [londonPlace], proposed: [londonPlace] });

      const both = applyReviewChanges(london, changes, [office, remote]);
      expect(both).toMatchObject({ issue: null, settings: { locations: [dublinOffice], remote: { searchLocations: [londonPlace] } } });
      expect(searchedFrom(both.settings)).toEqual(["London"]);
      const remoteOnly = applyReviewChanges(london, changes, [remote]);
      expect(remoteOnly).toMatchObject({ issue: null, settings: { locations: london.locations, remote: { searchLocations: [londonPlace] } } });
      expect(searchedFrom(remoteOnly.settings)).toEqual(["London"]);
      // The owner skipped the list: nothing is listed, so remote search follows the office as it does on the Where tab.
      const officeOnly = applyReviewChanges(london, changes, [office]);
      expect(officeOnly).toMatchObject({ issue: null, settings: { locations: [dublinOffice], remote: { searchLocations: [] } } });
      expect(searchedFrom(officeOnly.settings)).toEqual(["Dublin"]);
    });

    it.each(orders)("still drops the list when the office change leaves the same places (%s)", (_order, inOrder) => {
      // Only the distance changes, so remote search runs from London whichever changes are accepted.
      const wider = { field: "locations" as const, value: [{ city: "London", country: "GB", radiusKm: 80 }], reason: "A longer commute is fine." };
      expect(buildReviewChanges(london, inOrder(wider)).map((change) => change.field)).toEqual(["locations"]);
      const restated = { field: "locations" as const, value: [{ city: "London", country: "GB", radiusKm: 55 }], reason: "Unchanged." };
      expect(buildReviewChanges(london, inOrder(restated))).toEqual([]);
    });
  });

  describe("a changed free text", () => {
    const notes = (current: string | null, proposed: string | null) => describeReviewChange({ field: "notesMd", current, proposed });
    const kept = "Prefer teams that publish their design system.\nNo agencies.";

    it("shows lines added after an unchanged paragraph as added, with nothing removed", () => {
      expect(notes(kept, `${kept}\n\nAvoid roles with weekend on-call.\nHybrid is fine.`)).toEqual({ kind: "lines", blocks: [
        { text: kept, tone: "keep" },
        { text: "Avoid roles with weekend on-call.\nHybrid is fine.", tone: "add" },
      ] });
    });

    it("shows trailing lines taken out as removed", () => {
      expect(notes(`${kept}\nAvoid roles with weekend on-call.  `, `${kept}   \n`)).toEqual({ kind: "lines", blocks: [
        { text: kept, tone: "keep" },
        { text: "Avoid roles with weekend on-call.", tone: "drop" },
      ] });
    });

    it("shows a change in the middle between the lines that stay", () => {
      expect(notes("First line.\nOld middle.\nLast line.", "First line.\nNew middle.\nAnother new line.\nLast line.")).toEqual({ kind: "lines", blocks: [
        { text: "First line.", tone: "keep" },
        { text: "Old middle.", tone: "drop" },
        { text: "New middle.\nAnother new line.", tone: "add" },
        { text: "Last line.", tone: "keep" },
      ] });
    });

    it("shows both texts whole when no line is kept", () => {
      expect(notes("Only remote roles.\n", "Hybrid roles in town are fine.\n")).toEqual({ kind: "text", from: "Only remote roles.\n", to: "Hybrid roles in town are fine.\n" });
    });

    it("shows both texts whole when they differ only in spacing, with no line marked as going or added", () => {
      const spaced: Array<[string, string]> = [
        ["First line.\r\nLast line.", "First line.\nLast line."],
        ["First line.  \nLast line.", "First line.\nLast line."],
        ["First line.\nLast line.", "First line.\n\nLast line."],
        ["First line.\nLast line.", "First line.\nLast line.\n"],
      ];
      for (const [from, to] of spaced) expect(notes(from, to)).toEqual({ kind: "text", from, to });
    });

    it("keeps the old text over No additional preferences when the text is cleared", () => {
      expect(notes(kept, null)).toEqual({ kind: "text", from: kept, to: null });
      expect(notes(kept, "")).toEqual({ kind: "text", from: kept, to: "" });
    });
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
    expect(reviewQuestionsSchema.safeParse([{ ...questions[0], text: "Which roles \uD83D should we search for?" }, ...questions.slice(1)]).success).toBe(false);
    expect(reviewQuestionsSchema.safeParse([{ ...questions[0], options: ["Design \uDE00", "Product Operations Lead"] }, ...questions.slice(1)]).success).toBe(false);
    expect(reviewQuestionsSchema.safeParse([{ ...questions[0], options: ["Design \u{1F600}", "Product Operations Lead"] }, ...questions.slice(1)]).success).toBe(true);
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

  it("keeps owner text storable, so a database refusal cannot quote it in an error", () => {
    // PostgreSQL refuses U+0000, and in jsonb half of a surrogate pair; the cut at the limit can leave such a half.
    const emojiAtLimit = `${"a".repeat(REVIEW_LIMITS.anythingElse - 1)}\u{1F600}`;
    const answers = parseReviewAnswers(questions, { selections: {}, notes: { roles: `Synthetic\u0000 note ${"b".repeat(REVIEW_LIMITS.answerNote)}` }, anythingElse: `\u0000${emojiAtLimit}` });
    expect(answers.anythingElse).toBe("a".repeat(REVIEW_LIMITS.anythingElse - 1));
    expect(answers.answers[0].note).toHaveLength(REVIEW_LIMITS.answerNote);
    expect(answers.answers[0].note.startsWith("Synthetic note b")).toBe(true);
    expect(JSON.stringify(answers)).not.toMatch(/\\u0000|\\ud83d/i);
    expect(storableOwnerText("Caf\u00e9 \u{1F600} plans\u0000", 2_000)).toBe("Caf\u00e9 \u{1F600} plans");
    expect(() => parseReviewAnswers(questions, { selections: {}, notes: {}, anythingElse: "\u0000" })).toThrow(/at least one/);
  });
});

describe("retry for search review tasks in Activity", () => {
  const reviewId = "55555555-5555-4555-8555-555555555555";
  const task = (id: string, phase: unknown, kind = "search_review") => ({ id, kind, payload: { reviewId, phase } });

  it("closes a task once its review no longer waits on it", () => {
    const tasks = [task("ask", "questions"), task("draft", "proposal"), task("other", "questions", "question"), task("broken", "unknown")];
    expect(closedReviewTaskIds(tasks, [{ id: reviewId, status: "questions_pending" }])).toEqual(["draft", "broken"]);
    expect(closedReviewTaskIds(tasks, [{ id: reviewId, status: "proposal_pending" }])).toEqual(["ask", "broken"]);
    expect(closedReviewTaskIds(tasks, [{ id: reviewId, status: "dismissed" }])).toEqual(["ask", "draft", "broken"]);
    expect(closedReviewTaskIds(tasks, [])).toEqual(["ask", "draft", "broken"]);
  });
});
