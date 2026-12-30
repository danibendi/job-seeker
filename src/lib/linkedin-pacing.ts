// Pure rules for how much LinkedIn is read, and when. The database code lives
// in linkedin-pacing-store.ts; everything here is deterministic and unit-tested.
//
// The reader is one person's own account, used to read job listings for her own
// search. LinkedIn's terms forbid automated reading, and nothing here removes
// the risk that LinkedIn restricts the account or makes the reader
// undetectable. These rules only keep the reading small, spread out and quick
// to stop. Protecting the account comes before collecting more roles, so every
// rule errs towards reading less.

import { isValidTimeZone, zonedDateParts } from "./time";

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
  profileSaveSeconds: number;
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
  /** How far back the first pass looks, in days: 14 unless the installation sets 1 to 30. */
  firstPassDays: number;
  /** Most that a calendar month of reading may cost, in US dollars; null only when the installation says "off". */
  monthlyUsd: number | null;
};

export const LINKEDIN_PACING_DEFAULTS: LinkedinPacingSettings = {
  sittingResultPages: 10,
  sittingJobPages: 20,
  sittingSeconds: 30 * 60,
  dailySittings: 2,
  dailyResultPages: 20,
  dailyJobPages: 40,
  dailySeconds: 60 * 60,
  profileSaveSeconds: 120,
  sittingGapSeconds: 3 * 60 * 60,
  windowStartMinute: 8 * 60,
  windowEndMinute: 20 * 60,
  rampDays: 3,
  restDaysAfterCheck: [3, 7, 14],
  restDaysAfterSignOut: 1,
  restDaysAfterRefusal: 2,
  firstPassDays: 14,
  monthlyUsd: 15,
};

/** The setting that caps a month's spending, and the range it accepts. "off" is the only way to have no ceiling. */
export const LINKEDIN_MONTHLY_USD_ENV = "COMPASS_LINKEDIN_MONTHLY_USD";
export const LINKEDIN_MONTHLY_USD_RANGE = [1, 500] as const;
/** What a reading counts for when its cost never arrived: more than a full reading is expected to cost. */
export const LINKEDIN_UNREPORTED_READING_USD = 0.5;

/** The installation settings, by name, with the range each accepts. */
export const LINKEDIN_PACING_ENV = {
  COMPASS_LINKEDIN_SITTING_RESULT_PAGES: [1, 15],
  COMPASS_LINKEDIN_SITTING_JOB_PAGES: [1, 30],
  COMPASS_LINKEDIN_SITTING_MINUTES: [5, 45],
  COMPASS_LINKEDIN_DAILY_SITTINGS: [1, 4],
  COMPASS_LINKEDIN_DAILY_RESULT_PAGES: [1, 60],
  COMPASS_LINKEDIN_DAILY_JOB_PAGES: [1, 120],
  COMPASS_LINKEDIN_DAILY_MINUTES: [5, 180],
  COMPASS_LINKEDIN_PROFILE_SAVE_SECONDS: [30, 600],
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

/** A whole number of dollars, or "off" for no ceiling. Anything else, an empty value included, keeps the default. */
function monthlyUsd(raw: string | undefined, fallback: number | null) {
  const value = raw?.trim().toLowerCase();
  if (value === "off") return null;
  if (!value || !/^\d{1,3}$/.test(value)) return fallback;
  const amount = Number(value);
  return amount >= LINKEDIN_MONTHLY_USD_RANGE[0] && amount <= LINKEDIN_MONTHLY_USD_RANGE[1] ? amount : fallback;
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
    profileSaveSeconds: whole(env, "COMPASS_LINKEDIN_PROFILE_SAVE_SECONDS", defaults.profileSaveSeconds),
    sittingGapSeconds: whole(env, "COMPASS_LINKEDIN_SITTING_GAP_HOURS", defaults.sittingGapSeconds / 3_600) * 3_600,
    windowStartMinute,
    windowEndMinute,
    rampDays: whole(env, "COMPASS_LINKEDIN_RAMP_DAYS", defaults.rampDays),
    restDaysAfterCheck: restDays(env.COMPASS_LINKEDIN_REST_DAYS_AFTER_CHECK, defaults.restDaysAfterCheck),
    restDaysAfterSignOut: whole(env, "COMPASS_LINKEDIN_REST_DAYS_AFTER_SIGN_OUT", defaults.restDaysAfterSignOut),
    restDaysAfterRefusal: whole(env, "COMPASS_LINKEDIN_REST_DAYS_AFTER_REFUSAL", defaults.restDaysAfterRefusal),
    firstPassDays: whole(env, "COMPASS_LINKEDIN_FIRST_PASS_DAYS", defaults.firstPassDays),
    monthlyUsd: monthlyUsd(env[LINKEDIN_MONTHLY_USD_ENV], defaults.monthlyUsd),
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

/** The first day of the calendar month after the one `day` is in. */
export function firstDayOfNextMonth(day: string) {
  const [year, month] = day.split("-").map(Number);
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
}

/**
 * The moment a local clock in `timeZone` shows `minute` minutes after midnight
 * on `day`. On the day clocks go forward, a time the clock skips gives the
 * moment of the jump (the first moment that exists after it). On the day they
 * go back, a time shown twice gives one of its two moments, always the same one.
 */
export function zonedMinuteToUtc(day: string, minute: number, timeZone: string) {
  const wanted = Date.parse(`${day}T00:00:00Z`) + minute * 60_000;
  const shownAt = (instant: number) => {
    const shown = zonedDateParts(new Date(instant), timeZone);
    return Date.parse(`${shown.date}T00:00:00Z`) + (shown.hour * 60 + shown.minute) * 60_000;
  };
  const offsetAt = (instant: number) => shownAt(instant) - instant;
  const first = wanted - offsetAt(wanted);
  const second = wanted - offsetAt(first);
  if (shownAt(second) === wanted) return new Date(second);
  if (shownAt(first) === wanted) return new Date(first);
  // The clock never shows this time: find the minute it jumps over it.
  let before = Math.min(first, second), after = Math.max(first, second);
  const offsetAfter = offsetAt(after);
  while (after - before > 60_000) {
    const middle = before + Math.floor((after - before) / 120_000) * 60_000;
    if (offsetAt(middle) === offsetAfter) after = middle; else before = middle;
  }
  return new Date(after);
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
  /** The reading could not say what it last saw, or its connection did not stay the one required (see `readingInDoubt`). */
  inDoubt?: boolean;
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
  /** A sitting is still running (whichever day it started), or a sign-in or a browser that may not have closed yet holds the profile. */
  open: boolean;
  profileSaveUntil?: Date | null;
  /** What this calendar month's readings have cost so far, in US dollars. */
  monthSpentUsd?: number;
};

/** A planned reading is the daily one the app starts itself; "search_now" is the owner pressing Search now. */
export type ReadPurpose = "planned" | "search_now";
/**
 * What one reading is allowed. `deadlineAt` is the moment it must have ended,
 * fixed when the reading is granted: the worker counts its time from the
 * grant, not from when it gets round to starting.
 */
export type LinkedinPace = { maxResultPages: number; maxJobPages: number; maxSeconds: number; deadlineAt: string };
export type ReadRefusal =
  | { reason: "busy" | "profile_saving" }
  | { reason: "resting"; until: string; cause: RestCause }
  | { reason: "read_recently"; hours: number }
  | { reason: "outside_hours" }
  | { reason: "daily_done" }
  | { reason: "month_spent" };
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
  const day = { sittings: settings.dailySittings, resultPages: settings.dailyResultPages, jobPages: settings.dailyJobPages, seconds: settings.dailySeconds };
  const full = { resultPages: settings.sittingResultPages, jobPages: settings.sittingJobPages, seconds: settings.sittingSeconds };
  if (!ramping) return { sitting: full, day };
  // Half size, never under the shortest sitting the rules allow, and never over the day's own ceilings.
  const sitting = {
    resultPages: Math.min(day.resultPages, half(full.resultPages)),
    jobPages: Math.min(day.jobPages, half(full.jobPages)),
    seconds: Math.min(day.seconds, Math.max(MIN_SITTING_SECONDS, half(full.seconds))),
  };
  return { sitting, day: { sittings: 1, ...sitting } };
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

/**
 * LinkedIn refused, slowed down or asked for a check today: nothing more is
 * read today. The same holds after a reading that ended without its worker's
 * report, or whose worker could not say what its reader last saw, or whose
 * connection did not stay the one required, because what it met is not known.
 */
function backedOffToday(today: SittingSummary[]) {
  return today.some((sitting) => sitting.stopReason === "source_backoff" || sitting.stopReason === "authentication_required"
    || (sitting.endedAt !== null && (sitting.resultPages === null || sitting.inDoubt === true)));
}

function remaining(settings: LinkedinPacingSettings, input: PacingInput) {
  const { sitting, day } = limits(settings, linkedinRamping(settings, input));
  const spent = used(input.today);
  const pace: Omit<LinkedinPace, "deadlineAt"> = {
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

const MINUTE_MS = 60_000;

/** What the owner's clock shows at `instant`, as minutes after her midnight. */
function localMinute(instant: number, timeZone: string) {
  const shown = zonedDateParts(new Date(instant), timeZone);
  return shown.hour * 60 + shown.minute;
}

/** How far the owner's clock is ahead of UTC in the minute `instant` falls in. */
function zoneOffsetMs(instant: number, timeZone: string) {
  const minute = Math.floor(instant / MINUTE_MS) * MINUTE_MS;
  const shown = zonedDateParts(new Date(minute), timeZone);
  return Date.parse(`${shown.date}T00:00:00Z`) + (shown.hour * 60 + shown.minute) * MINUTE_MS - minute;
}

function insideWakingHours(settings: LinkedinPacingSettings, instant: number, timeZone: string) {
  const minute = localMinute(instant, timeZone);
  return minute >= settings.windowStartMinute && minute < settings.windowEndMinute;
}

/**
 * The first moment after `now` at which the owner's clock is outside her
 * waking hours, or null when it already is. It goes by what her clock shows:
 * on the day clocks go back an hour is shown twice, so the hours can end and
 * begin again, and the end that counts is the next one.
 */
export function wakingHoursEnd(settings: LinkedinPacingSettings, input: Pick<PacingInput, "now" | "timeZone">) {
  const now = input.now.getTime();
  if (!insideWakingHours(settings, now, input.timeZone)) return null;
  // No clock change before the usual end: that end is the one.
  const usual = zonedMinuteToUtc(localDay(input.now, input.timeZone), settings.windowEndMinute, input.timeZone).getTime();
  if (usual > now && zoneOffsetMs(now, input.timeZone) === zoneOffsetMs(usual - MINUTE_MS, input.timeZone)) return new Date(usual);
  // A clock change lies between: look minute by minute. A day and two hours covers any day.
  let at = Math.floor(now / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let tries = 0; tries < 26 * 60 && insideWakingHours(settings, at, input.timeZone); tries += 1) at += MINUTE_MS;
  return new Date(at);
}

/** This month's readings have reached the ceiling the installation set. */
function monthSpent(settings: LinkedinPacingSettings, input: Pick<PacingInput, "monthSpentUsd">) {
  return settings.monthlyUsd !== null && (input.monthSpentUsd ?? 0) >= settings.monthlyUsd;
}

/**
 * Whether LinkedIn may be read now, and how much. In order: one sitting at a
 * time; no reading during a rest; then the month's spending; then the day's
 * allowance; then the gap since the last sitting. A planned reading also starts and ends inside the owner's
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
  if (input.profileSaveUntil && input.profileSaveUntil > input.now) return { allowed: false, reason: "profile_saving" };
  // Checked before a reading starts, so a month can pass its ceiling by one reading's cost.
  if (monthSpent(settings, input)) return { allowed: false, reason: "month_spent" };
  const { pace, anyLeft } = remaining(settings, input);
  const last = input.today.at(-1);
  if (!anyLeft || (purpose === "planned" && last && !leftUnread(last))) return { allowed: false, reason: "daily_done" };
  const previous = last ?? input.lastBeforeToday ?? null;
  if (previous && sittingEnd(previous).getTime() + settings.sittingGapSeconds * 1_000 > input.now.getTime()) {
    return { allowed: false, reason: "read_recently", hours: Math.round(settings.sittingGapSeconds / 3_600) };
  }
  const now = input.now.getTime();
  const granted = (maxSeconds: number): ReadDecision => (
    { allowed: true, pace: { ...pace, maxSeconds, deadlineAt: new Date(now + maxSeconds * 1_000).toISOString() } });
  if (purpose === "planned") {
    const end = wakingHoursEnd(settings, input);
    const left = end ? Math.floor((end.getTime() - now) / 1_000) : -1;
    if (left < MIN_SITTING_SECONDS) return { allowed: false, reason: "outside_hours" };
    return granted(Math.min(pace.maxSeconds, left));
  }
  return granted(pace.maxSeconds);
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
  const earliest = Math.max(resting ?? now, gapEnd, input.profileSaveUntil?.getTime() ?? now);
  const day = localDay(new Date(resting ?? now), zone);
  /** The first planned day after `from`; the schedule may pass over days, and a week always holds one. */
  const allowedAfter = (from: string) => {
    let next = nextDay(from);
    for (let tries = 0; tries < 7 && !dayAllowed(next); tries += 1) next = nextDay(next);
    return next;
  };
  const later = (from: string) => {
    const next = allowedAfter(from);
    // The gap, or a profile still being saved, can reach into the morning after
    // a late sitting, or past that day's hours: then the planned day after it.
    // Both end within a day (the gap is at most 12 hours), so that day's hours
    // are always free of them.
    return inWindow(next, earliest) ?? inWindow(allowedAfter(next), earliest) as Date;
  };
  // Nothing more this month once its spending ceiling is reached: the next reading is in the new month.
  if (monthSpent(settings, input)) {
    // The first day of the new month, or the day a rest ends if that is later.
    const first = firstDayOfNextMonth(localDay(input.now, zone));
    let next = first > day ? first : day;
    for (let tries = 0; tries < 7 && !dayAllowed(next); tries += 1) next = nextDay(next);
    return inWindow(next, earliest) ?? later(next);
  }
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
  "connection_refused", "configuration_required", "browser_unavailable", "app_api_error", "worker_error", "cancelled", "lease_expired", "not_reported"] as const;

/**
 * How the worker's last question to its reader ended, asked before the browser
 * closed: no reader was started, nothing more was seen, trouble was seen, or
 * the reader had already ended or did not answer and so could add nothing.
 */
const FINAL_CHECKS: readonly string[] = ["not_needed", "clear", "trouble", "reader_gone", "unanswered"];

/** The troubles that end a reading at a sign-in stop, and those that end it at a back-off. */
const SIGN_IN_TROUBLES: readonly string[] = ["challenge", "different_account", "signed_out"];
const BACK_OFF_TROUBLES: readonly string[] = ["refused", "slow", "errors"];

/**
 * How bad a trouble is, from 0 (none): slow answers or errors end the reading
 * and the day; a refusal also starts a rest; a sign-out means the owner has to
 * sign in again; a check or another account is the worst. The worst trouble a
 * reading met decides how it ended, whichever came first: a check after a
 * refusal is a check.
 */
export function troubleRank(trouble: string | null | undefined) {
  if (trouble === "challenge" || trouble === "different_account") return 4;
  if (trouble === "signed_out") return 3;
  if (trouble === "refused") return 2;
  return trouble === "slow" || trouble === "errors" ? 1 : 0;
}

/**
 * The second trouble kept beside the one a reading ended with: a refusal if it
 * met one, because a refusal has a consequence of its own (its rest), and
 * otherwise the first other word.
 */
export function troubleKeptBeside(ending: string | null, words: ReadonlyArray<string | null | undefined>): LinkedinTrouble | null {
  const others = words.filter((word): word is LinkedinTrouble => typeof word === "string" && (LINKEDIN_TROUBLES as readonly string[]).includes(word) && word !== ending);
  return others.includes("refused") ? "refused" : others[0] ?? null;
}

/**
 * A finished reading that leaves doubt about what it met: its worker's last
 * question to the reader got no answer (the reader had ended, or did not
 * reply), or the worker did not say how that question ended although it
 * started a browser, or the provider's last report of the connection
 * contradicted the one required. Nothing more is read that day.
 */
export function readingInDoubt(record: Record<string, unknown> | null | undefined) {
  if (!record) return false;
  if (object(record.connection)?.held === false) return true;
  if (record.browserOpened === false) return false;
  // In local mode a failed close is the tab itself. A hosted browser can
  // still be awaiting provider shutdown after its tab confirmed closure.
  if (object(record.connection)?.mode === "local" && record.browserClosed === false) return true;
  return record.finalCheck !== "clear" && record.finalCheck !== "trouble" && record.finalCheck !== "not_needed";
}

/**
 * How a reading ended and what trouble it met, as a pair that fits. A sign-in
 * stop goes with a check, another account or a sign-out; a back-off with a
 * refusal, slow answers or errors; any other ending with no trouble. Where the
 * worker's two words do not fit, or one is missing or is not a word at all,
 * the more careful reading wins: a named trouble makes the ending its kind of
 * stop, and a stop with no fitting trouble counts as the worst of its kind (a
 * check, a refusal).
 */
export function readingEnding(stop: unknown, named: unknown): { stopReason: string; trouble: LinkedinTrouble | null } {
  const stopReason = typeof stop === "string" && (STOP_REASONS as readonly string[]).includes(stop) ? stop : "not_reported";
  const trouble = typeof named === "string" && (LINKEDIN_TROUBLES as readonly string[]).includes(named) ? named as LinkedinTrouble : null;
  if (stopReason === "authentication_required") return { stopReason, trouble: trouble && SIGN_IN_TROUBLES.includes(trouble) ? trouble : "challenge" };
  if (stopReason === "source_backoff") return { stopReason, trouble: trouble && BACK_OFF_TROUBLES.includes(trouble) ? trouble : "refused" };
  if (trouble) return { stopReason: SIGN_IN_TROUBLES.includes(trouble) ? "authentication_required" : "source_backoff", trouble };
  return { stopReason, trouble: null };
}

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
  /** A second, milder trouble the reading also met (a refusal before a check); the worst one is `trouble`. */
  earlierTrouble: LinkedinTrouble | null;
  leftJobPages: number | null;
  leftSearches: number | null;
  connectionCountry: string | null;
  /** Megabytes and US dollars the browser provider reported for this reading; null when they never arrived. */
  trafficMb: number | null;
  costUsd: number | null;
  /** Whether the reading started a browser, and whether the worker confirmed it stopped; null when the worker did not say. */
  browserOpened: boolean | null;
  browserClosed: boolean | null;
  /** The task attempt the app stamped on the record when it stored it; null on a record as a worker sent it. */
  attempt: number | null;
  /** The numbers kept with the sitting. Never page content, an address, or an account name. */
  record: Record<string, unknown>;
};

/** The connection types a worker records: the provider's home-type connection, or a local browser. */
const CONNECTION_MODES: readonly string[] = ["managed", "local"];

/** A language tag a browser can report, such as "en" or "en-GB": a language and a region the runtime knows, nothing else. */
function knownLanguage(tag: string) {
  if (!/^[a-z]{2,3}(-[A-Z]{2})?$/.test(tag)) return false;
  try {
    const [language, region] = tag.split("-");
    if (!new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(language)) return false;
    return !region || Boolean(new Intl.DisplayNames(["en"], { type: "region", fallback: "none" }).of(region));
  } catch {
    return false;
  }
}

function amount(value: unknown, maximum: number) {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d{1,7}(\.\d{1,40})?$/.test(value.trim()) ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= maximum ? parsed : null;
}

/**
 * Megabytes and dollars for one reading, from the usage the browser provider
 * reported when the browser stopped. A reading costs nothing only when its
 * worker says so: it started no browser, or it used the operator's own local
 * browser. Otherwise the cost is known once the provider confirmed the stop
 * and named its figures; a browser that was started and has no such figures
 * (its stop was not confirmed, say) has no known cost, which is never counted
 * as nothing.
 */
export function readingCost(usage: unknown, reading: { browserOpened: boolean | null; local: boolean }): { trafficMb: number | null; costUsd: number | null } {
  if (reading.browserOpened === false || reading.local) return { trafficMb: 0, costUsd: 0 };
  const source = object(usage);
  // Figures are final only once the provider confirmed the browser stopped.
  if (!source || typeof source.id !== "string" || !source.id || source.status !== "stopped") return { trafficMb: null, costUsd: null };
  const browser = amount(source.browserCost, 1_000), traffic = amount(source.proxyCost, 1_000), megabytes = amount(source.proxyUsedMb, 1_000_000);
  return {
    trafficMb: megabytes === null ? null : Math.round(megabytes * 1_000) / 1_000,
    costUsd: browser === null || traffic === null ? null : Math.round((browser + traffic) * 10_000) / 10_000,
  };
}

/**
 * The worker's own record of one sitting, reduced to the numbers this app
 * keeps. Anything else it sent is dropped, so a record can hold no page
 * content, address or account name whatever the worker wrote into it.
 */
export function sittingRecord(pace: unknown): SittingRecord | null {
  const source = object(pace);
  if (!source || source.schemaVersion !== 1) return null;
  // The worst trouble the worker names decides the ending, whichever of its two words holds it.
  const named = readingEnding(source.stopReason, source.trouble);
  const before = typeof source.earlierTrouble === "string" && (LINKEDIN_TROUBLES as readonly string[]).includes(source.earlierTrouble) ? source.earlierTrouble as LinkedinTrouble : null;
  // Even a contradictory pair carries evidence. Keep both the named
  // trouble and the conservative interpretation of the stop.
  const explicit = readingEnding(null, source.trouble).trouble;
  const words = [before, named.trouble, explicit];
  const worst = words.reduce((a, b) => troubleRank(b) > troubleRank(a) ? b : a, named.trouble);
  const { stopReason, trouble } = worst ? readingEnding(null, worst) : named;
  const earlierTrouble = troubleKeptBeside(trouble, words);
  const browserOpened = typeof source.browserOpened === "boolean" ? source.browserOpened : null;
  const browserClosed = typeof source.browserClosed === "boolean" ? source.browserClosed : null;
  const left = object(source.left);
  const connection = object(source.connection);
  const browser = object(source.browser);
  // Only values that are what they claim to be are kept: a country the runtime
  // knows, a connection type the worker records, a real timezone, real language tags.
  const country = typeof connection?.country === "string" && /^[a-z]{2}$/i.test(connection.country) && knownLanguage(`en-${connection.country.toUpperCase()}`)
    ? connection.country.toLowerCase() : null;
  const mode = typeof connection?.mode === "string" && CONNECTION_MODES.includes(connection.mode) ? connection.mode : null;
  const timeZone = typeof browser?.timeZone === "string" && browser.timeZone.length <= 64 && isValidTimeZone(browser.timeZone) ? browser.timeZone : null;
  const languages = Array.isArray(browser?.languages)
    ? browser.languages.filter((item): item is string => typeof item === "string" && knownLanguage(item)).slice(0, 6) : [];
  const attempt = count(source.attempt, 1_000);
  const resultPages = count(source.resultPages, 1_000), jobPages = count(source.jobPages, 1_000), seconds = count(source.seconds, 86_400);
  return {
    resultPages, jobPages, seconds, stopReason, trouble, earlierTrouble,
    leftJobPages: count(left?.jobPages), leftSearches: count(left?.searches, 1_000),
    connectionCountry: country,
    trafficMb: amount(source.trafficMb, 1_000_000), costUsd: amount(source.costUsd, 1_000),
    browserOpened, browserClosed,
    attempt: attempt && attempt >= 1 ? attempt : null,
    record: {
      schemaVersion: 1,
      resultPages, jobPages, seconds, stopReason, trouble, earlierTrouble, browserOpened, browserClosed,
      finalCheck: typeof source.finalCheck === "string" && FINAL_CHECKS.includes(source.finalCheck) ? source.finalCheck : null,
      jobsFromList: count(source.jobsFromList, 1_000), jobsByAddress: count(source.jobsByAddress, 1_000),
      allowance: numbers(source.allowance, ["resultPages", "jobPages", "seconds"]),
      left: numbers(source.left, ["jobPages", "searches"]),
      responses: numbers(source.responses, ["pages", "slow", "refused", "errors"]),
      gaps: numbers(source.gaps, ["count", "totalSeconds", "minSeconds", "maxSeconds"]),
      longPauses: numbers(source.longPauses, ["count", "totalSeconds", "skipped"]),
      onPage: {
        ...numbers(source.onPage, ["commands", "wheelNotches", "wheelBackNotches", "pointerMoves", "clicks", "scriptClicks", "scriptScrolls", "accountMenus"]),
        waits: numbers(object(source.onPage)?.waits, ["count", "totalMs", "minMs", "maxMs"]),
      },
      connection: connection ? {
        mode, country,
        addressStable: typeof connection.addressStable === "boolean" ? connection.addressStable : null,
        // Whether the provider's last report still showed the connection required: false when it contradicted it.
        held: typeof connection.held === "boolean" ? connection.held : null,
      } : null,
      browser: browser ? { timeZone, languages, window: numbers(browser.window, ["width", "height"], 100_000) } : null,
      startSeconds: typeof source.startSeconds === "number" && Number.isFinite(source.startSeconds) && source.startSeconds >= 0 && source.startSeconds <= 3_600 ? source.startSeconds : null,
      startWaitSeconds: typeof source.startWaitSeconds === "number" && Number.isFinite(source.startWaitSeconds) && source.startWaitSeconds >= 0 && source.startWaitSeconds <= 600 ? source.startWaitSeconds : null,
    },
  };
}

export const LINKEDIN_SCAN_STOP_REASONS = ["source_cap", "authentication_required", "configuration_required", "browser_unavailable", "pagination_unverified", "detail_unavailable", "page_budget", "detail_budget", "time_budget", "source_backoff"] as const;

const STOP_DETAILS = [
  ...LINKEDIN_TROUBLES, "detail_identity_mismatch", "detail_evidence_unavailable", "company_identity_unavailable",
  "repeated_page", "result_boundary_unverified", "list_not_scrollable", "pagination_unverified", "page_not_fully_loaded",
];

/** Only categories and counts from browser stops can enter a result or checkpoint. */
function storedStops(value: unknown) {
  const reasons: readonly string[] = [...LINKEDIN_SCAN_STOP_REASONS, "cloud_lifecycle_uncertain"];
  return Array.isArray(value) ? value.flatMap((item) => {
    const stop = object(item);
    if (!stop || typeof stop.reason !== "string" || !reasons.includes(stop.reason)) return [];
    const kept: Record<string, unknown> = { reason: stop.reason };
    if (stop.track === "fresh" || stop.track === "backfill") kept.track = stop.track;
    if (stop.operation === "search" || stop.operation === "detail") kept.operation = stop.operation;
    if (typeof stop.detail === "string" && STOP_DETAILS.includes(stop.detail)) kept.detail = stop.detail;
    if (stop.schemaVersion === 1) kept.schemaVersion = 1;
    for (const key of ["authenticated", "challenge", "identityMatched"]) {
      if (typeof stop[key] === "boolean") kept[key] = stop[key];
    }
    if (count(stop.identityCount) !== null) kept.identityCount = stop.identityCount;
    return [kept];
  }) : [];
}

const PACE_HOLDERS = ["linkedin_collection", "linkedin_collection_result"] as const;

/**
 * The record of one reading as the app stores it: the worker's numbers reduced
 * to the known ones, the megabytes and dollars the provider reported for its
 * browser, and the task attempt it belongs to. `collection` is what holds the
 * worker's `pace` and `browser_usage` side by side.
 */
export function storedPace(collection: unknown, attempt: number): Record<string, unknown> | null {
  const source = object(collection);
  const sent = object(source?.pace);
  // A record the app already stamped for another attempt is that attempt's
  // reading coming back (a worker repeating the checkpoint it was handed), not
  // a reading of this one.
  if (sent && "attempt" in sent && sent.attempt !== attempt) return null;
  const reduced = sittingRecord(sent);
  if (!reduced) return null;
  const local = object(reduced.record.connection)?.mode === "local";
  return { ...reduced.record, attempt, ...readingCost(source?.browser_usage, { browserOpened: reduced.browserOpened, local }) };
}

/**
 * A checkpoint as it is handed to the worker that takes the task up again:
 * without the reading record of the attempt before, which is on the reading's
 * own row and is nothing the new attempt did.
 */
export function withoutStoredPace<T extends Record<string, unknown>>(value: T): T {
  const strip = (holder: Record<string, unknown>) => {
    const { pace: _pace, ...rest } = holder;
    void _pace;
    return rest;
  };
  let next: Record<string, unknown> = "pace" in value ? strip(value) : value;
  for (const key of PACE_HOLDERS) {
    const inner = object(next[key]);
    if (inner && "pace" in inner) next = { ...next, [key]: strip(inner) };
  }
  return next as T;
}

/**
 * What a worker sent (a result or a checkpoint) with every copy of its reading
 * record replaced by the stored form, so no other copy of it is kept anywhere.
 * Call it on the worker's own value, before it is merged with anything stored:
 * the attempt stamp says which attempt reported the record.
 */
export function withStoredPace<T extends Record<string, unknown>>(value: T, attempt: number): T {
  const replace = (holder: Record<string, unknown>) => {
    const { pace: _pace, ...rest } = holder;
    void _pace;
    if ("stops" in rest) rest.stops = storedStops(rest.stops);
    const stored = storedPace(holder, attempt);
    return stored ? { ...rest, pace: stored } : rest;
  };
  let next: Record<string, unknown> = "pace" in value || "stops" in value ? replace(value) : value;
  for (const key of PACE_HOLDERS) {
    const inner = object(next[key]);
    if (inner && ("pace" in inner || "stops" in inner)) next = { ...next, [key]: replace(inner) };
  }
  return next as T;
}

/**
 * The stored record of this attempt's reading, from a task's result or
 * checkpoint. A record another attempt left behind is not this reading's: a
 * retry that never reports counts as its whole allowance.
 */
export function pacesFromTask(result: unknown, checkpoint: unknown, attempt: number) {
  return [object(result), object(checkpoint)].flatMap((source) => {
    const candidates = [object(source?.linkedin_collection)?.pace, source?.pace, object(source?.linkedin_collection_result)?.pace];
    return candidates.flatMap((candidate) => {
      const record = sittingRecord(candidate);
      return record?.attempt === attempt ? [record] : [];
    });
  });
}

export function paceFromTask(result: unknown, checkpoint: unknown, attempt: number) {
  return pacesFromTask(result, checkpoint, attempt)[0] ?? null;
}
