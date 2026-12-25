// Pure rules for how much LinkedIn is read, and when. The database code lives
// in linkedin-pacing-store.ts; everything here is deterministic and unit-tested.
//
// The reader is one person's own account, used to read job listings for her own
// search. LinkedIn's terms forbid automated reading, and nothing here removes
// the risk that LinkedIn restricts the account or makes the reader
// undetectable. These rules only keep the reading small, spread out and quick
// to stop. Protecting the account comes before collecting more roles, so every
// rule errs towards reading less.

import { zonedDateParts } from "./time";

export type LinkedinPacingSettings = {
  /** One reading ("sitting"). The worker never reads more than 15, 30 and 45 minutes whatever is set. */
  sittingResultPages: number;
  sittingJobPages: number;
  sittingSeconds: number;
  /** One calendar day in the owner's timezone. */
  dailySittings: number;
  dailyResultPages: number;
  dailyJobPages: number;
  dailySeconds: number;
  /** Least time between the end of one sitting and the start of the next. */
  sittingGapSeconds: number;
  /** Waking hours, as minutes after local midnight. Planned readings start and end inside them. */
  windowStartMinute: number;
  windowEndMinute: number;
  /** After any sign-in or rest: this many days of one half-size sitting a day. */
  rampDays: number;
  /** Days of rest after the owner signs in again following a check: the first, second and third within 30 days. */
  restDaysAfterCheck: number[];
  restDaysAfterSignOut: number;
  restDaysAfterRefusal: number;
  /** How far back the first pass looks. */
  firstPassDays: number;
};

export const LINKEDIN_PACING_DEFAULTS: LinkedinPacingSettings = {
  sittingResultPages: 10,
  sittingJobPages: 20,
  sittingSeconds: 30 * 60,
  dailySittings: 2,
  dailyResultPages: 20,
  dailyJobPages: 40,
  dailySeconds: 60 * 60,
  sittingGapSeconds: 3 * 60 * 60,
  windowStartMinute: 8 * 60,
  windowEndMinute: 20 * 60,
  rampDays: 3,
  restDaysAfterCheck: [3, 7, 14],
  restDaysAfterSignOut: 1,
  restDaysAfterRefusal: 2,
  firstPassDays: 30,
};

/** The installation settings, by name, with the range each accepts. */
export const LINKEDIN_PACING_ENV = {
  COMPASS_LINKEDIN_SITTING_RESULT_PAGES: [1, 15],
  COMPASS_LINKEDIN_SITTING_JOB_PAGES: [1, 30],
  COMPASS_LINKEDIN_SITTING_MINUTES: [5, 45],
  COMPASS_LINKEDIN_DAILY_SITTINGS: [1, 4],
  COMPASS_LINKEDIN_DAILY_RESULT_PAGES: [1, 60],
  COMPASS_LINKEDIN_DAILY_JOB_PAGES: [1, 120],
  COMPASS_LINKEDIN_DAILY_MINUTES: [5, 180],
  COMPASS_LINKEDIN_SITTING_GAP_HOURS: [1, 12],
  COMPASS_LINKEDIN_RAMP_DAYS: [0, 14],
  COMPASS_LINKEDIN_REST_DAYS_AFTER_SIGN_OUT: [0, 30],
  COMPASS_LINKEDIN_REST_DAYS_AFTER_REFUSAL: [0, 30],
  COMPASS_LINKEDIN_FIRST_PASS_DAYS: [1, 30],
} as const;

type Env = Record<string, string | undefined>;

function whole(env: Env, name: keyof typeof LINKEDIN_PACING_ENV, fallback: number) {
  const raw = env[name]?.trim();
  if (!raw || !/^\d{1,4}$/.test(raw)) return fallback;
  const [low, high] = LINKEDIN_PACING_ENV[name];
  const value = Number(raw);
  // A value outside its range is a mistake, not a wish: keep the default.
  return value >= low && value <= high ? value : fallback;
}

function window(raw: string | undefined, fallback: readonly [number, number]): readonly [number, number] {
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(raw?.trim() ?? "");
  if (!match) return fallback;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  return end - start >= 60 ? [start, end] : fallback;
}

function restDays(raw: string | undefined, fallback: number[]) {
  if (!raw?.trim()) return fallback;
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length < 1 || parts.length > 5 || parts.some((part) => !/^\d{1,2}$/.test(part) || Number(part) > 60)) return fallback;
  return parts.map(Number);
}

/**
 * Every ceiling, window and rest period is an installation setting. A missing,
 * unreadable or out-of-range value keeps the default; nothing here can fail a
 * worker's claim.
 */
export function linkedinPacingSettings(env: Env = process.env): LinkedinPacingSettings {
  const defaults = LINKEDIN_PACING_DEFAULTS;
  const [windowStartMinute, windowEndMinute] = window(env.COMPASS_LINKEDIN_READ_WINDOW, [defaults.windowStartMinute, defaults.windowEndMinute]);
  return {
    sittingResultPages: whole(env, "COMPASS_LINKEDIN_SITTING_RESULT_PAGES", defaults.sittingResultPages),
    sittingJobPages: whole(env, "COMPASS_LINKEDIN_SITTING_JOB_PAGES", defaults.sittingJobPages),
    sittingSeconds: whole(env, "COMPASS_LINKEDIN_SITTING_MINUTES", defaults.sittingSeconds / 60) * 60,
    dailySittings: whole(env, "COMPASS_LINKEDIN_DAILY_SITTINGS", defaults.dailySittings),
    dailyResultPages: whole(env, "COMPASS_LINKEDIN_DAILY_RESULT_PAGES", defaults.dailyResultPages),
    dailyJobPages: whole(env, "COMPASS_LINKEDIN_DAILY_JOB_PAGES", defaults.dailyJobPages),
    dailySeconds: whole(env, "COMPASS_LINKEDIN_DAILY_MINUTES", defaults.dailySeconds / 60) * 60,
    sittingGapSeconds: whole(env, "COMPASS_LINKEDIN_SITTING_GAP_HOURS", defaults.sittingGapSeconds / 3_600) * 3_600,
    windowStartMinute,
    windowEndMinute,
    rampDays: whole(env, "COMPASS_LINKEDIN_RAMP_DAYS", defaults.rampDays),
    restDaysAfterCheck: restDays(env.COMPASS_LINKEDIN_REST_DAYS_AFTER_CHECK, defaults.restDaysAfterCheck),
    restDaysAfterSignOut: whole(env, "COMPASS_LINKEDIN_REST_DAYS_AFTER_SIGN_OUT", defaults.restDaysAfterSignOut),
    restDaysAfterRefusal: whole(env, "COMPASS_LINKEDIN_REST_DAYS_AFTER_REFUSAL", defaults.restDaysAfterRefusal),
    firstPassDays: whole(env, "COMPASS_LINKEDIN_FIRST_PASS_DAYS", defaults.firstPassDays),
  };
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/** The owner's calendar day, as yyyy-mm-dd. */
export function localDay(date: Date, timeZone: string) {
  return zonedDateParts(date, timeZone).date;
}

function nextDay(day: string) {
  const noon = new Date(`${day}T12:00:00Z`);
  noon.setUTCDate(noon.getUTCDate() + 1);
  return noon.toISOString().slice(0, 10);
}

/** The moment a local clock in `timeZone` shows `minute` minutes after midnight on `day`. */
export function zonedMinuteToUtc(day: string, minute: number, timeZone: string) {
  const wanted = Date.parse(`${day}T00:00:00Z`) + minute * 60_000;
  let guess = wanted;
  // The zone's offset at the guess moves the guess; a second pass settles a clock change.
  for (let pass = 0; pass < 3; pass += 1) {
    const shown = zonedDateParts(new Date(guess), timeZone);
    const shownAsUtc = Date.parse(`${shown.date}T00:00:00Z`) + (shown.hour * 60 + shown.minute) * 60_000;
    const drift = shownAsUtc - wanted;
    if (drift === 0) break;
    guess -= drift;
  }
  return new Date(guess);
}

/** What one sitting was allowed and what it did. A sitting that never reported counts as its whole allowance. */
export type SittingSummary = {
  startedAt: Date;
  endedAt: Date | null;
  allowedResultPages: number;
  allowedJobPages: number;
  allowedSeconds: number;
  resultPages: number | null;
  jobPages: number | null;
  seconds: number | null;
  stopReason: string | null;
  trouble: string | null;
  leftJobPages: number | null;
  leftSearches: number | null;
};

export type RestCause = "check" | "signed_out" | "refused";
const REST_CAUSES: readonly string[] = ["check", "signed_out", "refused"];

export type PacingInput = {
  now: Date;
  timeZone: string;
  /** When the owner last signed in. */
  connectedAt: Date | null;
  restUntil: Date | null;
  restCause: string | null;
  /** Sittings that started on the owner's current calendar day, oldest first. */
  today: SittingSummary[];
  /** The newest sitting from an earlier day, so the gap also holds across midnight. */
  lastBeforeToday?: SittingSummary | null;
  /** A sitting is still running (whichever day it started). */
  open: boolean;
};

/** A planned reading is the daily one the app starts itself; "search_now" is the owner pressing Search now. */
export type ReadPurpose = "planned" | "search_now";
export type LinkedinPace = { maxResultPages: number; maxJobPages: number; maxSeconds: number };
export type ReadRefusal =
  | { reason: "busy" }
  | { reason: "resting"; until: string; cause: RestCause }
  | { reason: "read_recently"; hours: number }
  | { reason: "outside_hours" }
  | { reason: "daily_done" };
export type ReadDecision = ({ allowed: true; pace: LinkedinPace }) | ({ allowed: false } & ReadRefusal);

const MIN_SITTING_SECONDS = 5 * 60;

function half(value: number) {
  return Math.max(1, Math.ceil(value / 2));
}

/** After any sign-in or rest the reading comes back slowly: one half-size sitting a day. */
export function linkedinRamping(settings: LinkedinPacingSettings, input: Pick<PacingInput, "now" | "connectedAt" | "restUntil">) {
  if (settings.rampDays <= 0) return false;
  const from = Math.max(input.connectedAt?.getTime() ?? Number.NEGATIVE_INFINITY, input.restUntil?.getTime() ?? Number.NEGATIVE_INFINITY);
  return Number.isFinite(from) && input.now.getTime() < from + settings.rampDays * DAY_MS;
}

function limits(settings: LinkedinPacingSettings, ramping: boolean) {
  const sitting = ramping
    ? { resultPages: half(settings.sittingResultPages), jobPages: half(settings.sittingJobPages), seconds: half(settings.sittingSeconds) }
    : { resultPages: settings.sittingResultPages, jobPages: settings.sittingJobPages, seconds: settings.sittingSeconds };
  const day = ramping
    ? { sittings: 1, ...sitting }
    : { sittings: settings.dailySittings, resultPages: settings.dailyResultPages, jobPages: settings.dailyJobPages, seconds: settings.dailySeconds };
  return { sitting, day };
}

function used(today: SittingSummary[]) {
  return today.reduce((total, sitting) => ({
    resultPages: total.resultPages + (sitting.resultPages ?? sitting.allowedResultPages),
    jobPages: total.jobPages + (sitting.jobPages ?? sitting.allowedJobPages),
    seconds: total.seconds + (sitting.seconds ?? sitting.allowedSeconds),
  }), { resultPages: 0, jobPages: 0, seconds: 0 });
}

function sittingEnd(sitting: SittingSummary) {
  return sitting.endedAt ?? new Date(sitting.startedAt.getTime() + sitting.allowedSeconds * 1_000);
}

/** LinkedIn refused, slowed down or asked for a check today: nothing more is read today. */
function backedOffToday(today: SittingSummary[]) {
  return today.some((sitting) => sitting.stopReason === "source_backoff" || sitting.stopReason === "authentication_required");
}

function remaining(settings: LinkedinPacingSettings, input: PacingInput) {
  const { sitting, day } = limits(settings, linkedinRamping(settings, input));
  const spent = used(input.today);
  const pace = {
    maxResultPages: Math.min(sitting.resultPages, day.resultPages - spent.resultPages),
    maxJobPages: Math.min(sitting.jobPages, day.jobPages - spent.jobPages),
    maxSeconds: Math.min(sitting.seconds, day.seconds - spent.seconds),
  };
  const anyLeft = input.today.length < day.sittings && !backedOffToday(input.today)
    && pace.maxResultPages >= 1 && pace.maxJobPages >= 1 && pace.maxSeconds >= MIN_SITTING_SECONDS;
  return { pace, anyLeft };
}

function leftUnread(sitting: SittingSummary | undefined) {
  return Boolean(sitting && ((sitting.leftJobPages ?? 0) > 0 || (sitting.leftSearches ?? 0) > 0));
}

/** Seconds from `now` to the end of the owner's waking hours today; negative outside them. */
function secondsLeftInWindow(settings: LinkedinPacingSettings, input: Pick<PacingInput, "now" | "timeZone">) {
  const local = zonedDateParts(input.now, input.timeZone);
  const minute = local.hour * 60 + local.minute;
  if (minute < settings.windowStartMinute || minute >= settings.windowEndMinute) return -1;
  return (settings.windowEndMinute - minute) * 60;
}

/**
 * Whether LinkedIn may be read now, and how much. In order: one sitting at a
 * time; no reading during a rest; then the day's allowance; then the gap since
 * the last sitting. A planned reading also starts and ends inside the owner's
 * waking hours, and a planned second sitting happens only if the first left
 * work unread; a Search now is the owner's own act, so it may come at any hour
 * and may use the second sitting for new roles.
 */
export function linkedinReadDecision(settings: LinkedinPacingSettings, input: PacingInput, purpose: ReadPurpose): ReadDecision {
  if (input.open) return { allowed: false, reason: "busy" };
  if (input.restUntil && input.restUntil > input.now) {
    const cause = REST_CAUSES.includes(input.restCause ?? "") ? input.restCause as RestCause : "check";
    return { allowed: false, reason: "resting", until: input.restUntil.toISOString(), cause };
  }
  const { pace, anyLeft } = remaining(settings, input);
  const last = input.today.at(-1);
  if (!anyLeft || (purpose === "planned" && last && !leftUnread(last))) return { allowed: false, reason: "daily_done" };
  const previous = last ?? input.lastBeforeToday ?? null;
  if (previous && sittingEnd(previous).getTime() + settings.sittingGapSeconds * 1_000 > input.now.getTime()) {
    return { allowed: false, reason: "read_recently", hours: Math.round(settings.sittingGapSeconds / 3_600) };
  }
  if (purpose === "planned") {
    const left = secondsLeftInWindow(settings, input);
    if (left < MIN_SITTING_SECONDS) return { allowed: false, reason: "outside_hours" };
    return { allowed: true, pace: { ...pace, maxSeconds: Math.min(pace.maxSeconds, left) } };
  }
  return { allowed: true, pace };
}

/**
 * When the next planned reading may start: a time drawn at random inside the
 * owner's waking hours, so it is different every day. A second sitting the same
 * day comes after the gap, if the first left work unread; otherwise the next
 * one is tomorrow. After a rest, the first reading is on the day the rest ends
 * or the day after. `random` returns a number from 0 up to 1. `dayAllowed`
 * says whether readings are planned on a calendar day at all (the owner's
 * search schedule); a day it refuses is passed over.
 */
export function nextLinkedinReadTime(settings: LinkedinPacingSettings, input: PacingInput, random: () => number = Math.random, dayAllowed: (day: string) => boolean = () => true) {
  const zone = input.timeZone;
  const latestStartMinute = Math.max(settings.windowStartMinute, settings.windowEndMinute - Math.ceil(settings.sittingSeconds / 60));
  const draw = (from: number, to: number) => {
    const value = random();
    const fraction = Number.isFinite(value) ? Math.min(0.999_999, Math.max(0, value)) : 0;
    return new Date(from + Math.floor(fraction * Math.max(1, to - from + 1)));
  };
  const inWindow = (day: string, notBefore: number, notAfter = Number.POSITIVE_INFINITY) => {
    const from = Math.max(notBefore, zonedMinuteToUtc(day, settings.windowStartMinute, zone).getTime());
    const to = Math.min(notAfter, zonedMinuteToUtc(day, latestStartMinute, zone).getTime());
    return from <= to ? draw(from, to) : null;
  };
  const now = input.now.getTime();
  const resting = input.restUntil && input.restUntil.getTime() > now ? input.restUntil.getTime() : null;
  const previous = input.today.at(-1) ?? input.lastBeforeToday ?? null;
  const gapEnd = previous ? sittingEnd(previous).getTime() + settings.sittingGapSeconds * 1_000 : Number.NEGATIVE_INFINITY;
  const earliest = Math.max(resting ?? now, gapEnd);
  const day = localDay(new Date(resting ?? now), zone);
  /** The first planned day after `from`; the schedule may pass over days, and a week always holds one. */
  const later = (from: string) => {
    let next = nextDay(from);
    for (let tries = 0; tries < 7 && !dayAllowed(next); tries += 1) next = nextDay(next);
    // The gap can still reach into the morning after a late sitting.
    return inWindow(next, gapEnd) ?? inWindow(nextDay(next), Number.NEGATIVE_INFINITY) as Date;
  };
  if (!dayAllowed(day)) return later(day);
  if (!resting && input.today.length) {
    const last = input.today.at(-1) as SittingSummary;
    if (remaining(settings, input).anyLeft && leftUnread(last)) {
      // Soon after the gap, not at a fixed hour: any time in the following hour and a half.
      const second = inWindow(day, earliest, earliest + 90 * 60_000);
      if (second) return second;
    }
    return later(day);
  }
  return inWindow(day, earliest) ?? later(day);
}

/** How far back the first pass looks, in seconds. */
export function linkedinFirstPassSeconds(settings: LinkedinPacingSettings = linkedinPacingSettings()) {
  return settings.firstPassDays * 24 * 60 * 60;
}

/** What kind of trouble a sitting ended with, as the worker names it. */
export const LINKEDIN_TROUBLES = ["challenge", "different_account", "signed_out", "refused", "slow", "errors"] as const;
export type LinkedinTrouble = (typeof LINKEDIN_TROUBLES)[number];

/**
 * The rest that starts when the owner signs in again. After a check (or another
 * account) it grows with each one in the last 30 days; after a plain sign-out
 * it is short. A sign-in with no trouble before it starts no rest.
 */
export function restAfterSignIn(settings: LinkedinPacingSettings, trouble: string | null, checksInLast30Days: number, now: Date): { until: Date; cause: RestCause } | null {
  let days = 0;
  let cause: RestCause = "signed_out";
  if (trouble === "challenge" || trouble === "different_account") {
    const steps = settings.restDaysAfterCheck;
    days = steps[Math.min(Math.max(checksInLast30Days, 1), steps.length) - 1] ?? 0;
    cause = "check";
  } else if (trouble === "signed_out") {
    days = settings.restDaysAfterSignOut;
  }
  return days > 0 ? { until: new Date(now.getTime() + days * DAY_MS), cause } : null;
}

/** LinkedIn refused or throttled a page without signing the owner out. */
export function restAfterRefusal(settings: LinkedinPacingSettings, now: Date): { until: Date; cause: RestCause } | null {
  return settings.restDaysAfterRefusal > 0 ? { until: new Date(now.getTime() + settings.restDaysAfterRefusal * DAY_MS), cause: "refused" } : null;
}

const STOP_REASONS = ["finished", "page_allowance", "job_allowance", "time_allowance", "source_backoff", "authentication_required",
  "connection_refused", "configuration_required", "browser_unavailable", "app_api_error", "cancelled", "lease_expired", "not_reported"] as const;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function count(value: unknown, maximum = 1_000_000) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maximum ? value : null;
}

function numbers(value: unknown, keys: readonly string[], maximum = 100_000_000) {
  const source = object(value);
  if (!source) return null;
  const kept: Record<string, number> = {};
  for (const key of keys) {
    const item = source[key];
    if (typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= maximum) kept[key] = item;
  }
  return kept;
}

export type SittingRecord = {
  resultPages: number | null;
  jobPages: number | null;
  seconds: number | null;
  stopReason: string;
  trouble: LinkedinTrouble | null;
  leftJobPages: number | null;
  leftSearches: number | null;
  connectionCountry: string | null;
  /** The numbers kept with the sitting. Never page content, an address, or an account name. */
  record: Record<string, unknown>;
};

/**
 * The worker's own record of one sitting, reduced to the numbers this app
 * keeps. Anything else it sent is dropped, so a record can hold no page
 * content, address or account name whatever the worker wrote into it.
 */
export function sittingRecord(pace: unknown): SittingRecord | null {
  const source = object(pace);
  if (!source || source.schemaVersion !== 1) return null;
  const stopReason = (STOP_REASONS as readonly string[]).includes(String(source.stopReason)) ? String(source.stopReason) : "not_reported";
  const trouble = (LINKEDIN_TROUBLES as readonly string[]).includes(String(source.trouble)) ? source.trouble as LinkedinTrouble : null;
  const left = object(source.left);
  const connection = object(source.connection);
  const browser = object(source.browser);
  const country = typeof connection?.country === "string" && /^[a-z]{2}$/i.test(connection.country) ? connection.country.toLowerCase() : null;
  const mode = typeof connection?.mode === "string" && /^[a-z_]{1,20}$/.test(connection.mode) ? connection.mode : null;
  const timeZone = typeof browser?.timeZone === "string" && /^[A-Za-z0-9_+\-/]{1,64}$/.test(browser.timeZone) ? browser.timeZone : null;
  const languages = Array.isArray(browser?.languages)
    ? browser.languages.filter((item): item is string => typeof item === "string" && /^[A-Za-z0-9-]{1,20}$/.test(item)).slice(0, 6) : [];
  const resultPages = count(source.resultPages, 1_000), jobPages = count(source.jobPages, 1_000), seconds = count(source.seconds, 86_400);
  return {
    resultPages, jobPages, seconds, stopReason, trouble,
    leftJobPages: count(left?.jobPages), leftSearches: count(left?.searches, 1_000),
    connectionCountry: country,
    record: {
      schemaVersion: 1,
      resultPages, jobPages, seconds, stopReason, trouble,
      jobsFromList: count(source.jobsFromList, 1_000), jobsByAddress: count(source.jobsByAddress, 1_000),
      allowance: numbers(source.allowance, ["resultPages", "jobPages", "seconds"]),
      left: numbers(source.left, ["jobPages", "searches"]),
      responses: numbers(source.responses, ["pages", "slow", "refused", "errors"]),
      gaps: numbers(source.gaps, ["count", "totalSeconds", "minSeconds", "maxSeconds"]),
      longPauses: numbers(source.longPauses, ["count", "totalSeconds", "skipped"]),
      onPage: {
        ...numbers(source.onPage, ["commands", "wheelNotches", "wheelBackNotches", "pointerMoves", "clicks", "scriptClicks", "scriptScrolls"]),
        waits: numbers(object(source.onPage)?.waits, ["count", "totalMs", "minMs", "maxMs"]),
      },
      connection: connection ? { mode, country, addressStable: typeof connection.addressStable === "boolean" ? connection.addressStable : null } : null,
      browser: browser ? { timeZone, languages, window: numbers(browser.window, ["width", "height"], 100_000) } : null,
      startSeconds: typeof source.startSeconds === "number" && Number.isFinite(source.startSeconds) && source.startSeconds >= 0 && source.startSeconds <= 3_600 ? source.startSeconds : null,
      startWaitSeconds: typeof source.startWaitSeconds === "number" && Number.isFinite(source.startWaitSeconds) && source.startWaitSeconds >= 0 && source.startWaitSeconds <= 600 ? source.startWaitSeconds : null,
    },
  };
}

/** Where a finished or failed search keeps the worker's sitting record. */
export function paceFromTask(result: unknown, checkpoint: unknown) {
  const direct = object(result);
  const collected = object(direct?.linkedin_collection) ?? direct;
  const kept = object(object(checkpoint)?.linkedin_collection_result);
  return collected?.pace ?? kept?.pace ?? null;
}
