import { z } from "zod";
import { countryName } from "./geography";
import {
  DEFAULT_RADIUS_KM,
  LIMITS,
  WORK_MODES,
  cutText,
  normalizeLocations,
  normalizeRemote,
  normalizeRemoteSearchLocations,
  uniqueTokens,
  type NormalizedRemoteSettings,
  type OfficeLocation,
  type RemoteSearchLocation,
  type SearchSettingsValues,
} from "./settings";

/**
 * A search review (DEV-127) may change only the Search and Where settings.
 * Schedule, follow-up and CV-tailoring preferences stay outside its reach.
 */
export type ReviewableSettings = {
  minimumFitScore: number;
  targetRoles: string[];
  languages: string[];
  excludedCompanies: string[];
  excludedKeywords: string[];
  notesMd: string | null;
  locations: OfficeLocation[];
  workModes: string[];
  remote: NormalizedRemoteSettings;
};

export const REVIEW_FIELDS = [
  "targetRoles",
  "minimumFitScore",
  "languages",
  "excludedCompanies",
  "excludedKeywords",
  "notesMd",
  "locations",
  "workModes",
  "remoteEnabled",
  "remoteCountries",
  "remoteSearchLocations",
  "remoteIncludeWorldwide",
  "remoteIncludeUnspecified",
] as const;
export type ReviewField = (typeof REVIEW_FIELDS)[number];

export const REVIEW_FIELD_LABELS: Record<ReviewField, string> = {
  targetRoles: "Target roles",
  minimumFitScore: "Minimum fit score",
  languages: "Languages I can work in",
  excludedCompanies: "Skip these companies",
  excludedKeywords: "Roles to exclude",
  notesMd: "Additional role preferences",
  locations: "Office locations",
  workModes: "Office work modes",
  remoteEnabled: "Remote roles",
  remoteCountries: "Remote · eligible to work from",
  remoteSearchLocations: "Remote · search from",
  remoteIncludeWorldwide: "Remote · worldwide roles",
  remoteIncludeUnspecified: "Remote · countries not stated",
};

export type ReviewFieldValue = string[] | number | string | null | boolean | OfficeLocation[] | RemoteSearchLocation[];

export const REVIEW_LIMITS = {
  minQuestions: 3,
  maxQuestions: 8,
  maxOptions: 8,
  maxChanges: REVIEW_FIELDS.length,
  note: 2_000,
  answerNote: 200,
  anythingElse: 2_000,
  notesMd: 4_000,
} as const;

/** Statuses in which a review is still open and the Settings card links to it. */
export const ACTIVE_REVIEW_STATUSES = ["questions_pending", "questions", "proposal_pending", "proposal"] as const;
export const REVIEW_STATUSES = [...ACTIVE_REVIEW_STATUSES, "applied", "undone", "dismissed", "stale", "no_changes"] as const;
export type SearchReviewStatus = (typeof REVIEW_STATUSES)[number];
export type SearchReviewPhase = "questions" | "proposal";

export function isActiveReviewStatus(status: string) {
  return (ACTIVE_REVIEW_STATUSES as readonly string[]).includes(status);
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The status in which a review waits on the assistant's task for each phase. */
export const REVIEW_PENDING_STATUS: Record<SearchReviewPhase, SearchReviewStatus> = { questions: "questions_pending", proposal: "proposal_pending" };

type ReviewTaskLike = { id: string; kind: string; payload: Record<string, unknown> };

/** The review and phase a search_review task works on, read from its payload. */
export function reviewTaskTarget(task: Pick<ReviewTaskLike, "kind" | "payload">): { reviewId: string; phase: SearchReviewPhase } | null {
  const { reviewId, phase } = task.payload;
  if (task.kind !== "search_review" || typeof reviewId !== "string" || !UUID_PATTERN.test(reviewId)) return null;
  return phase === "questions" || phase === "proposal" ? { reviewId, phase } : null;
}

/**
 * Review tasks whose review no longer waits on them (dismissed, answered,
 * applied and so on). The server refuses to retry these, so Activity offers no
 * Retry for them.
 */
export function closedReviewTaskIds(tasks: readonly ReviewTaskLike[], reviews: ReadonlyArray<{ id: string; status: string }>) {
  const statusById = new Map(reviews.map((review) => [review.id, review.status]));
  return tasks.filter((task) => {
    if (task.kind !== "search_review") return false;
    const target = reviewTaskTarget(task);
    return !target || statusById.get(target.reviewId) !== REVIEW_PENDING_STATUS[target.phase];
  }).map((task) => task.id);
}

export function reviewableSettings(settings: SearchSettingsValues): ReviewableSettings {
  return {
    minimumFitScore: settings.minimumFitScore,
    targetRoles: [...settings.targetRoles],
    languages: [...settings.languages],
    excludedCompanies: [...settings.excludedCompanies],
    excludedKeywords: [...settings.excludedKeywords],
    notesMd: settings.notesMd?.trim() ? settings.notesMd.trim() : null,
    locations: normalizeLocations(settings.locations),
    workModes: WORK_MODES.map((mode) => mode.id).filter((mode) => settings.workModes.includes(mode)),
    remote: normalizeRemote(settings.remote),
  };
}

/** Order-independent JSON for comparing setting values; shared with the browser bundle. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sameValue = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);

export function reviewFieldValue(settings: ReviewableSettings, field: ReviewField): ReviewFieldValue {
  switch (field) {
    case "remoteEnabled": return settings.remote.enabled;
    case "remoteCountries": return [...settings.remote.countries];
    case "remoteSearchLocations": return settings.remote.searchLocations.map((location) => ({ ...location }));
    case "remoteIncludeWorldwide": return settings.remote.includeWorldwide;
    case "remoteIncludeUnspecified": return settings.remote.includeUnspecified;
    case "locations": return settings.locations.map((location) => ({ ...location }));
    default: {
      const value = settings[field];
      return Array.isArray(value) ? [...value] : value;
    }
  }
}

/** Where remote search runs from now: the listed places, or the office locations while none is listed. */
export function remoteSearchPlaces(settings: ReviewableSettings): RemoteSearchLocation[] {
  const listed = settings.remote.searchLocations;
  return (listed.length ? listed : normalizeRemoteSearchLocations(settings.locations)).map(({ city, country }) => ({ city, country }));
}

export function withReviewField(settings: ReviewableSettings, field: ReviewField, value: ReviewFieldValue): ReviewableSettings {
  const next: ReviewableSettings = { ...settings, remote: { ...settings.remote } };
  switch (field) {
    case "remoteEnabled": next.remote.enabled = value as boolean; break;
    case "remoteCountries": next.remote.countries = value as string[]; break;
    case "remoteSearchLocations": next.remote.searchLocations = value as RemoteSearchLocation[]; break;
    case "remoteIncludeWorldwide": next.remote.includeWorldwide = value as boolean; break;
    case "remoteIncludeUnspecified": next.remote.includeUnspecified = value as boolean; break;
    case "minimumFitScore": next.minimumFitScore = value as number; break;
    case "notesMd": next.notesMd = value as string | null; break;
    case "locations": next.locations = value as OfficeLocation[]; break;
    default: next[field] = value as string[];
  }
  return next;
}

export class ReviewValidationError extends Error {}

/**
 * PostgreSQL cannot store U+0000 in text or jsonb, and jsonb refuses half of a
 * surrogate pair (an emoji cut in two); refuse both before any write. A whole
 * pair is one character to the `u` flag, so `\p{Cs}` matches only a stray half.
 */
const unstorable = (value: string) => value.includes("\u0000") || /\p{Cs}/u.test(value);
const UNSTORABLE = "must not contain a NUL character or half of a surrogate pair";
const storableText = (schema: z.ZodString) => schema.refine((value) => !unstorable(value), `Text ${UNSTORABLE}`);

function containsUnstorable(value: unknown): boolean {
  if (typeof value === "string") return unstorable(value);
  if (Array.isArray(value)) return value.some(containsUnstorable);
  if (value && typeof value === "object") return Object.entries(value).some(([key, item]) => unstorable(key) || containsUnstorable(item));
  return false;
}

function assertStorable(value: unknown, label: string) {
  if (containsUnstorable(value)) throw new ReviewValidationError(`${label} ${UNSTORABLE}`);
}

function strictList(raw: unknown, limit: number, label: string) {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) throw new ReviewValidationError(`${label} must be a list of text values`);
  const values = uniqueTokens(raw, Number.MAX_SAFE_INTEGER);
  if (values.length > limit) throw new ReviewValidationError(`${label} allows at most ${limit} values`);
  return values;
}

function strictBoolean(raw: unknown, label: string) {
  if (typeof raw !== "boolean") throw new ReviewValidationError(`${label} must be true or false`);
  return raw;
}

/**
 * Applies the same normalisers and limits as the Settings forms. Unlike the
 * forms, it refuses input that a normaliser would silently drop, so the
 * assistant cannot propose a value the owner would not see applied.
 */
export function normalizeReviewValue(field: ReviewField, raw: unknown): ReviewFieldValue {
  const label = REVIEW_FIELD_LABELS[field];
  assertStorable(raw, label);
  switch (field) {
    case "targetRoles": return strictList(raw, LIMITS.roles, label);
    case "languages": return strictList(raw, LIMITS.languages, label);
    case "excludedCompanies": return strictList(raw, LIMITS.companies, label);
    case "excludedKeywords": return strictList(raw, LIMITS.keywords, label);
    case "minimumFitScore": {
      // The Settings slider moves in steps of 5; any other value would be rounded by the next hand save.
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 100 || raw % 5 !== 0) throw new ReviewValidationError(`${label} must be a multiple of 5 from 0 to 100`);
      return raw;
    }
    case "notesMd": {
      if (raw === null) return null;
      if (typeof raw !== "string") throw new ReviewValidationError(`${label} must be text or null`);
      const text = raw.trim();
      if (text.length > REVIEW_LIMITS.notesMd) throw new ReviewValidationError(`${label} allows at most ${REVIEW_LIMITS.notesMd} characters`);
      return text || null;
    }
    case "locations": {
      if (!Array.isArray(raw)) throw new ReviewValidationError(`${label} must be a list`);
      const locations = normalizeLocations(raw);
      if (locations.length !== raw.length) throw new ReviewValidationError(`${label} needs a city and a two-letter country code for each place, without duplicates, at most ${LIMITS.locations}`);
      return locations;
    }
    case "remoteSearchLocations": {
      if (!Array.isArray(raw)) throw new ReviewValidationError(`${label} must be a list`);
      const locations = normalizeRemoteSearchLocations(raw);
      if (locations.length !== raw.length) throw new ReviewValidationError(`${label} needs a city and a two-letter country code for each place, without duplicates, at most ${LIMITS.remoteSearchLocations}`);
      return locations;
    }
    case "workModes": {
      if (!Array.isArray(raw) || raw.some((mode) => !WORK_MODES.some((option) => option.id === mode))) throw new ReviewValidationError(`${label} may contain only onsite and hybrid`);
      return WORK_MODES.map((mode) => mode.id).filter((mode) => raw.includes(mode));
    }
    case "remoteCountries": {
      if (!Array.isArray(raw) || raw.some((code) => typeof code !== "string" || !/^[A-Z]{2}$/.test(code.trim().toUpperCase()))) throw new ReviewValidationError(`${label} must be two-letter country codes`);
      const countries = normalizeRemote({ countries: raw }).countries;
      if (countries.length !== new Set(raw.map((code) => String(code).trim().toUpperCase())).size) throw new ReviewValidationError(`${label} allows at most ${LIMITS.remoteCountries} countries`);
      return countries;
    }
    case "remoteEnabled":
    case "remoteIncludeWorldwide":
    case "remoteIncludeUnspecified":
      return strictBoolean(raw, label);
  }
}

/** Fields edited on the Where tab; changing any of them must leave its rules satisfied. */
export const WHERE_FIELDS: readonly ReviewField[] = ["locations", "workModes", "remoteEnabled", "remoteCountries", "remoteSearchLocations", "remoteIncludeWorldwide", "remoteIncludeUnspecified"];

function touchesWhere(fields: readonly ReviewField[]) {
  return fields.some((field) => WHERE_FIELDS.includes(field));
}

/** The Where tab's save rules, applied to a whole candidate setting set. */
export function whereSettingsIssue(settings: ReviewableSettings) {
  if (!settings.locations.length && !settings.remote.enabled) return "Add an office location or allow remote roles";
  if (settings.remote.enabled && !settings.remote.searchLocations.length && !settings.locations.length) return "Add a remote search location";
  if (settings.locations.length && !settings.workModes.length) return "Pick at least one office work mode";
  return null;
}

export const reviewQuestionSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/).refine((id) => !["__proto__", "constructor", "prototype"].includes(id), "Choose another question ID"),
  text: storableText(z.string().trim().min(5).max(300)),
  choice: z.enum(["one", "many"]),
  options: z.array(storableText(z.string().trim().min(1).max(80))).min(2).max(REVIEW_LIMITS.maxOptions),
}).refine((question) => new Set(question.options.map((option) => option.toLowerCase())).size === question.options.length, "Options within a question must differ");

export const reviewQuestionsSchema = z.array(reviewQuestionSchema)
  .min(REVIEW_LIMITS.minQuestions).max(REVIEW_LIMITS.maxQuestions)
  .refine((questions) => new Set(questions.map((question) => question.id)).size === questions.length, "Question IDs must be unique");

export type ReviewQuestion = z.infer<typeof reviewQuestionSchema>;

export const reviewProposedChangeSchema = z.object({
  field: z.enum(REVIEW_FIELDS),
  value: z.unknown(),
  reason: storableText(z.string().trim().min(3).max(300)),
});

export const reviewProposalSchema = z.array(reviewProposedChangeSchema).max(REVIEW_LIMITS.maxChanges)
  .refine((changes) => new Set(changes.map((change) => change.field)).size === changes.length, "Propose each setting at most once");

export type ReviewChange = {
  id: string;
  field: ReviewField;
  current: ReviewFieldValue;
  proposed: ReviewFieldValue;
  reason: string;
};

export type ReviewAnswer = { questionId: string; selected: string[]; note: string };
export type ReviewAnswers = { answers: ReviewAnswer[]; anythingElse: string };

/**
 * Gives each office place proposed without a distance the distance it has now, or
 * the one the Where tab starts a new place with. Left out, the distance would be
 * saved as 0 km, and the card would offer the owner "Bristol · 0 km".
 */
function withDistances(raw: unknown, current: readonly OfficeLocation[]): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const place = item as { city?: unknown; country?: unknown; radiusKm?: unknown };
    const given = place.radiusKm;
    if (given != null && given !== "" && Number.isFinite(Number(given))) return item;
    // The same place as normalizeLocations will store: it cuts a city name at 80 characters.
    const city = cutText(String(place.city ?? "").trim(), 80).trim().toLowerCase();
    const country = String(place.country ?? "").trim().toUpperCase();
    const listed = current.find((existing) => existing.city.toLowerCase() === city && existing.country === country);
    return { ...place, radiusKm: listed?.radiusKm ?? DEFAULT_RADIUS_KM };
  });
}

/**
 * Validates and normalises a proposal against the current settings. Values that
 * equal the current setting are dropped. A proposal whose changes together would
 * break the Where tab's rules is refused, so its full set can always be applied.
 */
export function buildReviewChanges(current: ReviewableSettings, input: z.infer<typeof reviewProposalSchema>): ReviewChange[] {
  const items = input.map((item) => ({ field: item.field, reason: item.reason, proposed: normalizeReviewValue(item.field, item.field === "locations" ? withDistances(item.value, current.locations) : item.value) }));
  // The office locations the proposal would leave, wherever it lists that setting.
  const offices = (items.find((item) => item.field === "locations")?.proposed ?? current.locations) as OfficeLocation[];
  const changes: ReviewChange[] = [];
  let all = current;
  for (const { field, proposed, reason } of items) {
    const stored = reviewFieldValue(current, field);
    if (sameValue(stored, proposed)) continue;
    let existing = stored;
    if (field === "remoteSearchLocations") {
      // An empty list does not mean nowhere: remote search then uses the office
      // locations, as the Where tab shows. So the card names the places in use
      // now, and a proposal must name the places to use instead of clearing them.
      existing = remoteSearchPlaces(current);
      // Naming the places in use now changes nothing while the office locations
      // they come from stay as they are. When the proposal also changes those,
      // the list is what keeps remote search where it is, so it stays a change
      // of its own that the owner can accept with or without the office change.
      if (sameValue(existing, proposed) && sameValue(remoteSearchPlaces({ ...current, locations: offices }), proposed)) continue;
      if (!(proposed as RemoteSearchLocation[]).length) throw new ReviewValidationError(`${REVIEW_FIELD_LABELS.remoteSearchLocations} cannot be emptied: with no place listed, remote search uses the office locations. List the places to search from, or leave this setting out`);
    }
    changes.push({ id: `c${changes.length + 1}`, field, current: existing, proposed, reason: reason.trim() });
    all = withReviewField(all, field, proposed);
  }
  // Like the Settings tabs: a Search-only change never depends on the Where
  // tab, but a change to Where must leave it valid.
  const issue = touchesWhere(changes.map((change) => change.field)) ? whereSettingsIssue(all) : null;
  if (issue) throw new ReviewValidationError(`Together these changes are not a valid setting: ${issue}`);
  return changes;
}

/**
 * Applies the accepted subset; returns the resulting settings or the Where-rule
 * problem. Each accepted change is saved as proposed: an accepted list of remote
 * search places is stored even when it names the places in use now, so it holds
 * whether or not an office change is accepted with it.
 */
export function applyReviewChanges(current: ReviewableSettings, changes: readonly ReviewChange[], acceptedIds: readonly string[]) {
  const accepted = changes.filter((change) => acceptedIds.includes(change.id));
  let next = current;
  for (const change of accepted) next = withReviewField(next, change.field, change.proposed);
  return { settings: next, accepted, issue: touchesWhere(accepted.map((change) => change.field)) ? whereSettingsIssue(next) : null };
}

/** Settings patch for persistSettings: only top-level SearchSettingsValues keys. */
export function reviewableToPatch(settings: ReviewableSettings): Partial<SearchSettingsValues> {
  return {
    minimumFitScore: settings.minimumFitScore,
    targetRoles: settings.targetRoles,
    languages: settings.languages,
    excludedCompanies: settings.excludedCompanies,
    excludedKeywords: settings.excludedKeywords,
    notesMd: settings.notesMd,
    locations: settings.locations,
    workModes: settings.workModes,
    remote: settings.remote,
  };
}

/**
 * Owner-typed text as PostgreSQL can store it. A NUL character, or half of a
 * surrogate pair left by the cut at the limit, would make the database refuse
 * the write, and its error quotes the text. Neither carries meaning, so both
 * are removed rather than reported to the owner.
 */
export function storableOwnerText(raw: string, limit: number) {
  return raw.replaceAll("\u0000", "").trim().slice(0, limit).replace(/\p{Cs}/gu, "");
}

export function parseReviewAnswers(questions: readonly ReviewQuestion[], raw: { selections: Record<string, string[]>; notes: Record<string, string>; anythingElse: string }): ReviewAnswers {
  const answers: ReviewAnswer[] = [];
  for (const question of questions) {
    const picked = (Object.hasOwn(raw.selections, question.id) ? raw.selections[question.id] : []).filter((value, index, all) => question.options.includes(value) && all.indexOf(value) === index);
    if (question.choice === "one" && picked.length > 1) throw new ReviewValidationError("Pick one answer for each single-choice question");
    const note = storableOwnerText((Object.hasOwn(raw.notes, question.id) ? String(raw.notes[question.id] ?? "") : "").replace(/\s+/g, " "), REVIEW_LIMITS.answerNote);
    if (picked.length || note) answers.push({ questionId: question.id, selected: picked, note });
  }
  const anythingElse = storableOwnerText(raw.anythingElse, REVIEW_LIMITS.anythingElse);
  if (!answers.length && !anythingElse) throw new ReviewValidationError("Answer at least one question");
  return { answers, anythingElse };
}

export type ReviewChip = { text: string; tone: "keep" | "add" | "drop" };

function locationText(location: OfficeLocation | RemoteSearchLocation) {
  const place = `${location.city}, ${countryName(location.country)}`;
  return "radiusKm" in location ? `${place} · ${location.radiusKm} km` : place;
}

function listText(field: ReviewField, value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  if (field === "remoteCountries") return value.map((code) => countryName(String(code)));
  if (field === "workModes") return value.map((mode) => WORK_MODES.find((option) => option.id === mode)?.label ?? String(mode));
  if (field === "locations" || field === "remoteSearchLocations") return (value as Array<OfficeLocation | RemoteSearchLocation>).map(locationText);
  return value.map(String);
}

export type ReviewTextBlock = { text: string; tone: "keep" | "add" | "drop" };

/** Blank lines at a block's edges would only draw an empty coloured band; lines are compared, and so shown, without trailing white space. */
function textBlock(lines: string[], tone: ReviewTextBlock["tone"]): ReviewTextBlock[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return start < end ? [{ text: lines.slice(start, end).map((line) => line.trimEnd()).join("\n"), tone }] : [];
}

/**
 * A changed free text by lines, like the list chips: the lines both texts start
 * with and end with stay, the rest of the old text goes and the rest of the new
 * text is added. Null when no line is kept, so the card shows both texts whole,
 * and when the texts differ only in spacing (line ends, blank lines, spaces at a
 * line's end), which would leave a card with nothing marked as going or added.
 */
export function describeTextChange(from: string, to: string): ReviewTextBlock[] | null {
  const before = from.split(/\r?\n/);
  const after = to.split(/\r?\n/);
  const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();
  let head = 0;
  while (head < before.length && head < after.length && same(before[head], after[head])) head += 1;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && same(before[before.length - 1 - tail], after[after.length - 1 - tail])) tail += 1;
  const keptBefore = textBlock(after.slice(0, head), "keep");
  const removed = textBlock(before.slice(head, before.length - tail), "drop");
  const added = textBlock(after.slice(head, after.length - tail), "add");
  const keptAfter = textBlock(after.slice(after.length - tail), "keep");
  if ((!keptBefore.length && !keptAfter.length) || (!removed.length && !added.length)) return null;
  return [...keptBefore, ...removed, ...added, ...keptAfter];
}

/** What the proposal card shows: list fields as kept/added/removed chips, free text as kept/removed/added lines, scalars as before → after. */
export function describeReviewChange(change: Pick<ReviewChange, "field" | "current" | "proposed">):
  | { kind: "list"; chips: ReviewChip[] }
  | { kind: "score"; from: number; to: number }
  | { kind: "text"; from: string | null; to: string | null }
  | { kind: "lines"; blocks: ReviewTextBlock[] }
  | { kind: "switch"; from: string; to: string } {
  const { field } = change;
  if (field === "minimumFitScore") return { kind: "score", from: Number(change.current), to: Number(change.proposed) };
  if (field === "notesMd") {
    const from = (change.current as string | null) ?? null;
    const to = (change.proposed as string | null) ?? null;
    // Cleared text keeps the struck old text over "No additional preferences".
    const blocks = from?.trim() && to?.trim() ? describeTextChange(from, to) : null;
    return blocks ? { kind: "lines", blocks } : { kind: "text", from, to };
  }
  if (typeof change.proposed === "boolean") {
    const word = (value: unknown) => field === "remoteEnabled" ? (value ? "Allowed" : "Not allowed") : (value ? "Included" : "Not included");
    return { kind: "switch", from: word(change.current), to: word(change.proposed) };
  }
  const before = listText(field, change.current);
  const after = listText(field, change.proposed);
  // Exact text, so a casing-only edit shows as a removal and an addition.
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const chips: ReviewChip[] = [
    ...before.map((text): ReviewChip => ({ text, tone: afterSet.has(text) ? "keep" : "drop" })),
    ...after.filter((text) => !beforeSet.has(text)).map((text): ReviewChip => ({ text, tone: "add" })),
  ];
  // Chips read as the old order with additions at the end. When the saved list
  // has any other order (kept values moved, or additions before or between
  // them), show both full lists instead so the card matches what Apply saves.
  const chipOrder = [...before.filter((text) => afterSet.has(text)), ...after.filter((text) => !beforeSet.has(text))];
  if (chipOrder.join("\u0001") !== after.join("\u0001")) return { kind: "text", from: before.join(", "), to: after.join(", ") };
  return { kind: "list", chips };
}

export function appliedLabel(count: number) {
  return `${count} ${count === 1 ? "change" : "changes"} applied`;
}
