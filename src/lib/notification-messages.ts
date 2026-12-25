/**
 * What each phone notification says and who receives it. Pure functions: the
 * database side lives in notifications.ts.
 */

import { answerHref } from "@/lib/answer-link";

export const NOTIFICATION_SWITCHES = {
  high_fit: "highFitJobs",
  summary: "dailySummary",
  answer: "requestAnswered",
  tailoring: "tailoringReady",
  watchlist: "watchlistFindings",
  problem: "automationFailures",
} as const;

export type SwitchedCategory = keyof typeof NOTIFICATION_SWITCHES;
/** "search" is a summary still waiting for its scores; it becomes high_fit or summary. */
export type NotificationCategory = SwitchedCategory | "search" | "test";
export type DeviceScope = "all" | "problems";
export const DEVICE_SCOPES: readonly DeviceScope[] = ["all", "problems"];

/** All nine switches on the What to send card, including kinds sent by later work. */
export const ALL_NOTIFICATION_SWITCHES = [
  "highFitJobs", "dailySummary", "weeklyDigest", "tailoringReady", "requestAnswered",
  "interviewReminders", "followUpsDue", "watchlistFindings", "automationFailures",
] as const;
/** Switched on when the first device turns notifications on while every switch is off. */
export const FIRST_DEVICE_SWITCHES = ["highFitJobs", "requestAnswered", "tailoringReady", "automationFailures"] as const;

export type NotificationSwitches = Record<(typeof ALL_NOTIFICATION_SWITCHES)[number], boolean> & { minimumFitScore: number };
export type ComposedNotification = { category: NotificationCategory; title: string; body: string | null; url: string };
export type FoundRole = { id: string; title: string; company: string; fitScore: number | null };

export const TEST_NOTIFICATION: ComposedNotification = { category: "test", title: "Notifications work", body: null, url: "/settings?tab=notifications" };
/** LinkedIn signed the owner out during a search; the Settings card signs them in again. */
export const LINKEDIN_SIGNED_OUT_NOTIFICATION: ComposedNotification = { category: "problem", title: "LinkedIn needs you to sign in again", body: "Searches skip LinkedIn until you do.", url: "/settings?tab=search#linkedin" };
/** Tasks, with Retry and the worker pauses, are on the Operator page. */
const OPERATOR_TASKS = "/operator";

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** One line of plain text, cut at a word boundary when it is too long. */
export function clip(text: string, max: number) {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, "")}…`;
}

/** Removes emphasis and code-span markers, keeping identifiers such as ERR_CONNECTION_RESET intact. */
function plainText(line: string) {
  return line.split(/(`[^`]*`)/).map((part) => part.startsWith("`") && part.endsWith("`") && part.length > 1
    ? part.slice(1, -1)
    : part
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
      // Underscores emphasise only at word boundaries, so ERR__CONNECTION__RESET stays as it is.
      .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1$2")
      .replace(/(^|[^\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, "$1$2")
      .replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, "$1$2")).join("");
}

/** The first meaningful line of Markdown, without list or quote markers; a heading only when nothing else is there. */
export function firstLine(markdown: string) {
  const lines = markdown.split(/\r?\n/).map((raw) => ({
    heading: /^\s*#{1,6}\s/.test(raw),
    text: plainText(raw.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|>\s*|\d+[.)]\s+)/, "")).trim(),
  })).filter((line) => line.text);
  return (lines.find((line) => !line.heading) ?? lines[0])?.text ?? "";
}

function roleLabel(role: FoundRole) {
  return `${role.title} at ${role.company}${role.fitScore === null ? "" : ` (${role.fitScore})`}`;
}

/**
 * The single message a finished search sends: its high-fit roles when that
 * switch is on and any exist, otherwise the summary when that switch is on.
 * `quietWhenEmpty` is for a planned LinkedIn reading: LinkedIn is read in
 * several short sittings a day, so one that found no new role sends nothing.
 */
export function searchNotification(found: readonly FoundRole[], switches: Pick<NotificationSwitches, "highFitJobs" | "dailySummary" | "minimumFitScore">, options: { quietWhenEmpty?: boolean } = {}): ComposedNotification | null {
  if (options.quietWhenEmpty && !found.length) return null;
  const roles = [...new Map(found.map((role) => [role.id, role])).values()]
    .sort((left, right) => (right.fitScore ?? -1) - (left.fitScore ?? -1));
  const highFit = roles.filter((role) => role.fitScore !== null && role.fitScore >= switches.minimumFitScore);
  if (switches.highFitJobs && highFit.length) {
    const [best] = highFit;
    const more = highFit.length > 1 ? ` and ${highFit.length - 1} more` : "";
    const total = roles.length > highFit.length ? ` ${plural(roles.length, "new role")} in all.` : "";
    return {
      category: "high_fit",
      title: `${plural(highFit.length, "new high-fit role")}`,
      body: clip(`${roleLabel(best)}${more}.${total}`, 180),
      url: highFit.length === 1 ? `/jobs/${best.id}` : "/pipeline?stage=sourced",
    };
  }
  if (!switches.dailySummary) return null;
  if (!roles.length) return { category: "summary", title: "Search finished: no new roles", body: null, url: "/pipeline?stage=sourced" };
  const [first] = roles;
  // "Best fit" only when a score supports it; scoring may still be unfinished.
  const body = first.fitScore === null
    ? `${roleLabel(first)}${roles.length > 1 ? ` and ${roles.length - 1} more` : ""}.`
    : `Best fit: ${roleLabel(first)}.`;
  return { category: "summary", title: `Search finished: ${plural(roles.length, "new role")}`, body: clip(body, 180), url: "/pipeline?stage=sourced" };
}

export function answerNotification(assistantLabel: string, question: string, jobId: string | null, requestId: string): ComposedNotification {
  return {
    category: "answer",
    title: clip(`${assistantLabel || "Assistant"} answered your question`, 120),
    body: question.trim() ? `“${clip(question, 110)}”` : null,
    url: jobId ? answerHref(jobId, requestId) : "/activity?tab=requests",
  };
}

export function tailoringNotification(tailoringId: string, changeCount: number, job: { title: string; company: string }): ComposedNotification {
  return {
    category: "tailoring",
    title: changeCount > 0 ? `${plural(changeCount, "CV change")} to review` : "CV suggestions to review",
    body: clip(`${job.title} at ${job.company}`, 160),
    url: `/cv?tailoring=${tailoringId}`,
  };
}

export function watchlistNotification(label: string, findingsMd: string): ComposedNotification {
  const finding = firstLine(findingsMd);
  return { category: "watchlist", title: clip(`Watchlist: news at ${label}`, 120), body: finding ? clip(finding, 160) : null, url: "/watchlist" };
}

const FAILED_TITLES: Record<string, string> = { search: "A search failed", question: "A question failed", cv_tailor: "CV changes could not be prepared" };
const WAITING_TITLES: Record<string, string> = { search: "A search needs you", question: "A question needs you", cv_tailor: "CV changes need you" };

export function failedTaskNotification(kind: string, error: string): ComposedNotification {
  const reason = firstLine(error);
  return { category: "problem", title: FAILED_TITLES[kind] ?? FAILED_TITLES.search, body: reason ? clip(reason, 160) : null, url: OPERATOR_TASKS };
}

export function waitingTaskNotification(kind: string, message: string, linkedinSignIn: boolean): ComposedNotification {
  // A search held for a LinkedIn sign-in: the owner signs in on the Settings card, then retries it.
  if (linkedinSignIn) return { ...LINKEDIN_SIGNED_OUT_NOTIFICATION, body: "Sign in again in Settings, then retry the search in Operator." };
  const reason = firstLine(message);
  return { category: "problem", title: WAITING_TITLES[kind] ?? WAITING_TITLES.search, body: reason ? clip(reason, 160) : "Open Operator to continue it.", url: OPERATOR_TASKS };
}

/**
 * `resumeInActivity`: Activity's status row offers Resume for this pause. It does
 * so only for a usage limit that holds the assistant; any other pause, and a
 * usage limit on a worker whose work others still run, is resumed on the Operator page.
 */
export function pausedWorkerNotification(assistantLabel: string, reason: string, resumeInActivity: boolean): ComposedNotification {
  const why = reason === "usage_limit" ? "Usage limit reached." : reason === "login_required" ? "Its sign-in expired." : "It needs attention.";
  const where = reason === "usage_limit" && resumeInActivity ? { name: "Activity", url: "/activity" } : { name: "Operator", url: OPERATOR_TASKS };
  return { category: "problem", title: clip(`${assistantLabel || "Assistant"} is paused`, 120), body: `${why} Resume it in ${where.name}.`, url: where.url };
}

/**
 * Whether one device receives one kind. A device on "problems" hears about
 * problems even if that switch is off; that is the point of choosing it.
 */
export function deviceReceives(scope: string, category: NotificationCategory, switches: NotificationSwitches) {
  if (category === "test") return true;
  if (category === "search") return false;
  if (category === "problem") return scope === "problems" || switches.automationFailures;
  if (scope === "problems") return false;
  return switches[NOTIFICATION_SWITCHES[category]] === true;
}

export const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_DELAYS_SECONDS = [30, 120];

/**
 * What happens to a message after one delivery round: devices that received it
 * are remembered, and only a temporary failure on a device still owed the
 * message earns another attempt, a little later.
 */
export function afterDelivery(
  state: { attempts: number; deliveredTo: readonly string[] },
  outcome: { delivered: readonly string[]; transient: readonly string[] },
  now: Date,
) {
  const deliveredTo = [...new Set([...state.deliveredTo, ...outcome.delivered])];
  const attempts = state.attempts + 1;
  if (outcome.transient.length && attempts < MAX_DELIVERY_ATTEMPTS) {
    const delay = RETRY_DELAYS_SECONDS[Math.min(attempts - 1, RETRY_DELAYS_SECONDS.length - 1)];
    return { done: false as const, deliveredTo, retryTo: [...outcome.transient], attempts, nextAttemptAt: new Date(now.getTime() + delay * 1000) };
  }
  return { done: true as const, deliveredTo, retryTo: [] as string[], attempts, nextAttemptAt: null };
}

/**
 * The devices one delivery round goes to. A device hears only of events from
 * after it was turned on and that its scope and the switches allow now, and never
 * gets the same message twice. A retry goes only to the devices whose previous
 * attempt failed for the moment.
 */
export function owedDevices<Device extends { id: string; scope: string; createdAt: Date }>(
  devices: readonly Device[],
  message: { category: NotificationCategory; createdAt: Date; attempts: number; deliveredTo: readonly string[]; retryTo: readonly string[] },
  switches: NotificationSwitches,
) {
  return devices.filter((device) => device.createdAt <= message.createdAt
    && deviceReceives(device.scope, message.category, switches)
    && !message.deliveredTo.includes(device.id)
    && (message.attempts === 0 || message.retryTo.includes(device.id)));
}

export function deliveryOptions(category: NotificationCategory) {
  if (category === "test") return { ttlSeconds: 5 * 60, urgency: "high" as const };
  if (category === "problem") return { ttlSeconds: 24 * 60 * 60, urgency: "high" as const };
  return { ttlSeconds: 24 * 60 * 60, urgency: "normal" as const };
}
