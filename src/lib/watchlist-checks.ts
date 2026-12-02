import "server-only";

import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { activityLog, agentTasks, jobs, notificationPreferences, watchlistChecks, watchlistItems, watchlistRoles } from "@/db/schema";
import { sha256OpaqueToken, type AgentTaskGrant } from "@/lib/agent-task-contract";
import { fetchPublicJobList, fetchPublicPageHtml, PublicSourceFetchError } from "@/lib/public-source-fetch";
import { DEFAULT_TIME_ZONE, isValidTimeZone } from "@/lib/time";
import { assistantRoleId, isLinkedInUrl, jobBoardFromHtml, jobBoardFromUrl, JobListFormatError, parseJobList, type FullListSystem, type JobBoard, type ListedRole } from "@/lib/watchlist-sources";
import { isWatchlistSiteDue, type WatchlistCadence, type WatchlistCheckMethod, type WatchlistCheckView } from "@/lib/watchlist-status";
import { WorkerHttpError } from "@/lib/worker-auth";
import { getWorkspace } from "@/lib/workspace";
import { WORKSPACE_ID } from "@/lib/workspace-values";

type Database = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type TaskRow = typeof agentTasks.$inferSelect;

/** The search source behind the operator switch "Watchlist sites". */
export const WATCHLIST_SOURCE = "watchlist";
/** Sites frozen into one search, oldest check first; later ones wait for the next search. */
export const MAX_WATCHLIST_SITES_PER_SEARCH = 40;
/** Sites the assistant reads in one search; the rest wait for the next search. */
export const MAX_ASSISTANT_SITES_PER_SEARCH = 8;
/** Undecided roles handed to one search; the rest wait for the next. */
export const MAX_ROLES_TO_SCREEN = 80;
/** Roles the assistant may report from one page. */
export const MAX_ASSISTANT_ROLES = 300;
const PREPARE_START_BUDGET_MS = 10_000;
const SITE_DEADLINE_MS = 15_000;
const SITE_CONCURRENCY = 4;
const ROLE_BATCH = 500;

export type FrozenWatchlistSite = { id: string; label: string; url: string; cadence: WatchlistCadence };
export type WatchlistTaskPayload = { schemaVersion: 1; frozenAt: string; dueSites: FrozenWatchlistSite[] };
type WatchlistServerState = { prepared: boolean; assistantSiteIds: string[]; deferredSiteIds: string[] };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function taskUsesWatchlist(task: Pick<TaskRow, "kind" | "payload">) {
  return task.kind === "search" && Array.isArray(task.payload.sources) && task.payload.sources.includes(WATCHLIST_SOURCE);
}

const frozenSiteSchema = z.object({ id: z.uuid(), label: z.string(), url: z.string(), cadence: z.enum(["daily", "weekly"]) });
export function frozenWatchlist(task: Pick<TaskRow, "payload">): FrozenWatchlistSite[] {
  const parsed = z.array(frozenSiteSchema).safeParse(record(task.payload.watchlist).dueSites);
  return parsed.success ? parsed.data : [];
}

function serverState(task: Pick<TaskRow, "checkpoint">): WatchlistServerState {
  const state = record(record(task.checkpoint._server).watchlist);
  const ids = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  return { prepared: state.prepared === true, assistantSiteIds: ids(state.assistantSiteIds), deferredSiteIds: ids(state.deferredSiteIds) };
}

async function storeTimeZone(tx: Tx) {
  const [[preference], workspace] = await Promise.all([
    tx.select({ timeZone: notificationPreferences.timeZone }).from(notificationPreferences).where(eq(notificationPreferences.id, WORKSPACE_ID)).limit(1),
    getWorkspace(tx),
  ]);
  if (preference?.timeZone && isValidTimeZone(preference.timeZone)) return preference.timeZone;
  return isValidTimeZone(workspace.timeZone) ? workspace.timeZone : DEFAULT_TIME_ZONE;
}

/** The last successful check of each site, from the app's checks or owner MCP findings. */
async function lastGoodChecks(tx: Tx | Database) {
  const rows = await tx.select({ id: watchlistChecks.watchlistItemId, at: sql<Date>`max(${watchlistChecks.checkedAt})` })
    .from(watchlistChecks).where(eq(watchlistChecks.outcome, "checked")).groupBy(watchlistChecks.watchlistItemId);
  return new Map(rows.map((row) => [row.id, new Date(row.at)]));
}

/**
 * The Watchlist sites a new search checks: every site whose cadence has passed
 * (a new site at once), oldest check first, LinkedIn links skipped. The list is
 * frozen into the search so a retry or a later edit cannot change what it covers.
 */
export async function freezeDueWatchlistSites(tx: Tx, now = new Date()): Promise<WatchlistTaskPayload> {
  const [items, good, timeZone] = await Promise.all([
    tx.select().from(watchlistItems).orderBy(asc(watchlistItems.label)),
    lastGoodChecks(tx),
    storeTimeZone(tx),
  ]);
  const due = items.flatMap((item) => {
    if (isLinkedInUrl(item.url) || !/^https?:\/\//i.test(item.url)) return [];
    const app = good.get(item.id) ?? null;
    const lastGood = item.lastCheckedAt && (!app || item.lastCheckedAt > app) ? item.lastCheckedAt : app;
    return isWatchlistSiteDue(lastGood, item.cadence, now, timeZone) ? [{ item, lastGood }] : [];
  }).sort((left, right) => (left.lastGood?.getTime() ?? 0) - (right.lastGood?.getTime() ?? 0));
  return {
    schemaVersion: 1,
    frozenAt: now.toISOString(),
    dueSites: due.slice(0, MAX_WATCHLIST_SITES_PER_SEARCH).map(({ item }) => ({ id: item.id, label: item.label, url: item.url, cadence: item.cadence })),
  };
}

function activeGrant(taskId: string, grant: AgentTaskGrant, now: Date) {
  return and(
    eq(agentTasks.id, taskId),
    eq(agentTasks.status, "running"),
    eq(agentTasks.claimedBy, grant.workerId),
    eq(agentTasks.claimTokenHash, sha256OpaqueToken(grant.claimToken)),
    gt(agentTasks.leaseExpiresAt, now),
  );
}

/** Owner-facing reason for a failed list read; never an address, header or response body. */
export function listFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof JobListFormatError || /not JSON|not valid JSON|not HTML/.test(message)) return "The job list could not be read";
  if (/HTTP 404|HTTP 410/.test(message)) return "The job list was not found";
  if (/HTTP (\d+)/.test(message)) return `The site answered with an error (HTTP ${message.match(/HTTP (\d+)/)?.[1]})`;
  if (/size limit/.test(message)) return "The job list is too large to read";
  if (/redirect/i.test(message)) return "The site sent the request to another address";
  if (/public addresses|public DNS|HTTPS on port 443|invalid|too long/i.test(message)) return "The address cannot be read safely";
  return "The site didn't answer";
}

type SiteResult =
  | { siteId: string; method: "assistant"; error?: string; checkedAt?: Date }
  | { siteId: string; method: "full_list"; system: FullListSystem; roles: ListedRole[]; checkedAt: Date }
  | { siteId: string; method: "full_list"; system: FullListSystem; error: string; checkedAt: Date };

async function readSite(site: FrozenWatchlistSite): Promise<SiteResult> {
  const deadline = Date.now() + SITE_DEADLINE_MS;
  let board: JobBoard | null = jobBoardFromUrl(site.url);
  if (!board) {
    // A careers page that links to or embeds a full-list board is read as that board.
    try {
      const page = await fetchPublicPageHtml(site.url, Math.min(deadline, Date.now() + 10_000));
      board = jobBoardFromHtml(page.html, page.finalUrl);
    } catch (error) {
      if (!(error instanceof PublicSourceFetchError)) throw error;
      // An address that does not exist cannot be read by anyone; say so without the assistant.
      if (/could not be resolved/.test(error.message)) return { siteId: site.id, method: "assistant", error: "The site's address was not found", checkedAt: new Date() };
    }
  }
  if (!board) return { siteId: site.id, method: "assistant" };
  try {
    const roles = parseJobList(board.system, await fetchPublicJobList(board.listUrl, deadline));
    return { siteId: site.id, method: "full_list", system: board.system, roles, checkedAt: new Date() };
  } catch (error) {
    if (!(error instanceof PublicSourceFetchError) && !(error instanceof JobListFormatError)) throw error;
    return { siteId: site.id, method: "full_list", system: board.system, error: listFailureReason(error), checkedAt: new Date() };
  }
}

/** Inserts roles that are new to a site and refreshes the ones it listed before. Returns how many were new. */
async function upsertRoles(tx: Tx, siteId: string, checkId: string, seenAt: Date, roles: Array<{ externalId: string; title: string; location: string | null; url: string }>) {
  let fresh = 0;
  for (let start = 0; start < roles.length; start += ROLE_BATCH) {
    const rows = await tx.insert(watchlistRoles).values(roles.slice(start, start + ROLE_BATCH).map((role) => ({
      watchlistItemId: siteId, externalId: role.externalId, title: role.title, location: role.location, url: role.url,
      firstSeenAt: seenAt, lastSeenAt: seenAt, firstCheckId: checkId,
    }))).onConflictDoUpdate({
      target: [watchlistRoles.watchlistItemId, watchlistRoles.externalId],
      set: { lastSeenAt: seenAt, title: sql`excluded.title`, location: sql`excluded.location`, url: sql`excluded.url` },
    }).returning({ inserted: sql<boolean>`(xmax = 0)` });
    fresh += rows.filter((row) => row.inserted).length;
  }
  return fresh;
}

/**
 * The worker's step before the assistant starts: the app reads the full list of
 * each due site on Greenhouse, Lever or Ashby (directly or through a careers page
 * linking to one) and records what it found. Sites on other systems are marked
 * for the assistant. Network reads happen outside any transaction; results are
 * written only while the attempt still holds its lease. Each call handles what
 * fits its time budget and reports how many sites remain.
 */
export async function prepareWatchlistChecks(taskId: string, grant: AgentTaskGrant, now = new Date()) {
  const db = getDb();
  const [task] = await db.select().from(agentTasks).where(activeGrant(taskId, grant, now)).limit(1);
  if (!task) throw new WorkerHttpError("Task claim is invalid or expired", 403);
  const empty = { full_list_checked: 0, failed: 0, assistant_sites: 0, deferred: 0, remaining: 0 };
  if (!taskUsesWatchlist(task)) return empty;
  const sites = frozenWatchlist(task);
  // A "not checked" record from a search that stopped is replaced when the owner retries it.
  const handled = new Set((await db.select({ id: watchlistChecks.watchlistItemId }).from(watchlistChecks)
    .where(and(eq(watchlistChecks.taskId, task.id), ne(watchlistChecks.outcome, "not_checked")))).map((row) => row.id));
  const state = serverState(task);
  const classified = new Set([...state.assistantSiteIds, ...state.deferredSiteIds]);
  const queue = sites.filter((site) => !handled.has(site.id) && !classified.has(site.id));

  const started = Date.now();
  const results: SiteResult[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SITE_CONCURRENCY, queue.length) }, async () => {
    while (next < queue.length && Date.now() - started < PREPARE_START_BUDGET_MS) {
      const site = queue[next++];
      results.push(await readSite(site));
    }
  }));
  const remaining = queue.length - results.length;

  return db.transaction(async (tx) => {
    const writeNow = new Date();
    const [current] = await tx.select().from(agentTasks).where(activeGrant(taskId, grant, writeNow)).limit(1).for("update");
    if (!current) throw new WorkerHttpError("Task claim is invalid or expired", 403);
    const existing = new Set((await tx.select({ id: watchlistItems.id }).from(watchlistItems)
      .where(inArray(watchlistItems.id, results.length ? results.map((result) => result.siteId) : ["00000000-0000-4000-8000-000000000000"]))).map((row) => row.id));
    if (results.some((result) => result.method === "full_list" || result.error)) {
      await tx.delete(watchlistChecks).where(and(eq(watchlistChecks.taskId, current.id), eq(watchlistChecks.outcome, "not_checked"),
        inArray(watchlistChecks.watchlistItemId, results.map((result) => result.siteId))));
    }
    const latest = serverState(current);
    const assistant = [...latest.assistantSiteIds];
    const deferred = [...latest.deferredSiteIds];
    const summary = { ...empty, remaining };
    let newRoles = 0;
    for (const result of results) {
      if (!existing.has(result.siteId)) continue;
      if (result.method === "assistant" && result.error) {
        const [check] = await tx.insert(watchlistChecks).values({
          watchlistItemId: result.siteId, taskId: current.id, checkedAt: result.checkedAt ?? writeNow, method: "assistant", outcome: "failed", error: result.error,
        }).onConflictDoNothing({ target: [watchlistChecks.taskId, watchlistChecks.watchlistItemId] }).returning({ id: watchlistChecks.id });
        if (check) summary.failed += 1;
        continue;
      }
      if (result.method === "assistant") {
        if (assistant.includes(result.siteId) || deferred.includes(result.siteId)) continue;
        if (assistant.length < MAX_ASSISTANT_SITES_PER_SEARCH) assistant.push(result.siteId);
        else deferred.push(result.siteId);
        continue;
      }
      const failed = "error" in result;
      const [check] = await tx.insert(watchlistChecks).values({
        watchlistItemId: result.siteId, taskId: current.id, checkedAt: result.checkedAt, method: "full_list", jobSystem: result.system,
        outcome: failed ? "failed" : "checked", openCount: failed ? null : result.roles.length, error: failed ? result.error : null,
      }).onConflictDoNothing({ target: [watchlistChecks.taskId, watchlistChecks.watchlistItemId] }).returning({ id: watchlistChecks.id });
      if (!check) continue;
      if (failed) {
        summary.failed += 1;
        continue;
      }
      const fresh = await upsertRoles(tx, result.siteId, check.id, result.checkedAt, result.roles);
      await tx.update(watchlistChecks).set({ newCount: fresh }).where(eq(watchlistChecks.id, check.id));
      summary.full_list_checked += 1;
      newRoles += fresh;
    }
    summary.assistant_sites = assistant.length;
    summary.deferred = deferred.length;
    const server = record(current.checkpoint._server);
    await tx.update(agentTasks).set({
      checkpoint: { ...current.checkpoint, _server: { ...server, watchlist: { prepared: remaining === 0 || record(server.watchlist).prepared === true, assistantSiteIds: assistant, deferredSiteIds: deferred } } },
      updatedAt: writeNow,
    }).where(eq(agentTasks.id, current.id));
    if (summary.full_list_checked || summary.failed) {
      const parts = [
        ...(summary.full_list_checked ? [`Read ${summary.full_list_checked} Watchlist ${summary.full_list_checked === 1 ? "site" : "sites"} in full: ${newRoles} new ${newRoles === 1 ? "role" : "roles"}`] : []),
        ...(summary.failed ? [`${summary.failed} Watchlist ${summary.failed === 1 ? "site" : "sites"} could not be read`] : []),
      ];
      await tx.insert(activityLog).values({
        actor: "system", type: "watchlist_checked",
        message: `${parts.join("; ")}.`,
        payload: { task_id: current.id, full_list_checked: summary.full_list_checked, failed: summary.failed, new_roles: newRoles },
      });
    }
    return summary;
  });
}

function requireWatchlistTask(task: TaskRow) {
  if (task.kind !== "search") throw new WorkerHttpError("Capability is not available for this task kind", 403);
  if (!taskUsesWatchlist(task)) throw new WorkerHttpError("Watchlist sites are not enabled for this task", 403);
}

export const watchlistSiteCheckSchema = z.object({
  site_id: z.uuid(),
  outcome: z.enum(["checked", "failed"]),
  roles: z.array(z.object({ title: z.string().min(1).max(500), url: z.string().max(4000).optional(), location: z.string().max(1000).optional() })).max(MAX_ASSISTANT_ROLES).default([]),
  note: z.string().max(500).optional(),
  reason: z.string().max(160).optional(),
});

type RoleForModel = { role_id: string; site_id: string; site: string; title: string; location: string | null; url: string };

async function rolesFirstSeenBy(tx: Tx, checkId: string, label: string): Promise<RoleForModel[]> {
  const rows = await tx.select().from(watchlistRoles).where(and(eq(watchlistRoles.firstCheckId, checkId), eq(watchlistRoles.decision, "pending"))).orderBy(asc(watchlistRoles.title)).limit(MAX_ASSISTANT_ROLES);
  return rows.map((row) => ({ role_id: row.id, site_id: row.watchlistItemId, site: label, title: row.title, location: row.location, url: row.url }));
}

/**
 * The assistant's report on one site the app could not read in full: the roles it
 * saw (title, link, place) and a short note, or why it could not read the page.
 * One report per site and search; a repeat returns the first.
 */
export async function recordAssistantSiteCheck(task: TaskRow, input: z.infer<typeof watchlistSiteCheckSchema>, tx: Tx) {
  requireWatchlistTask(task);
  const state = serverState(task);
  if (!state.assistantSiteIds.includes(input.site_id)) throw new WorkerHttpError("This site is not one this search asks you to read", 400);
  const [site] = await tx.select().from(watchlistItems).where(eq(watchlistItems.id, input.site_id)).limit(1);
  if (!site) throw new WorkerHttpError("This site is no longer on the Watchlist", 409);
  const [previous] = await tx.select().from(watchlistChecks).where(and(eq(watchlistChecks.taskId, task.id), eq(watchlistChecks.watchlistItemId, site.id))).limit(1);
  if (previous?.outcome === "not_checked") await tx.delete(watchlistChecks).where(eq(watchlistChecks.id, previous.id));
  else if (previous) return { outcome: "already_recorded", check_id: previous.id, new_roles: await rolesFirstSeenBy(tx, previous.id, site.label) };
  const checkedAt = new Date();
  const roles = new Map<string, { externalId: string; title: string; location: string | null; url: string }>();
  if (input.outcome === "checked") {
    for (const role of input.roles) {
      const title = role.title.replace(/\s+/g, " ").trim().slice(0, 500);
      const location = role.location?.replace(/\s+/g, " ").trim().slice(0, 1_000) || null;
      if (role.url && isLinkedInUrl(role.url)) continue;
      // A page whose links the assistant cannot see still lists titles: such a role is
      // known by its title and place, and points at the site until a search finds its page.
      const link = role.url ? assistantRoleId(role.url) : null;
      const externalId = link ?? `title:${title.toLocaleLowerCase("en")}|${(location ?? "").toLocaleLowerCase("en")}`.slice(0, 1_000);
      if (roles.has(externalId)) continue;
      roles.set(externalId, { externalId, title, location, url: link ?? assistantRoleId(site.url) ?? site.url });
    }
  }
  const [check] = await tx.insert(watchlistChecks).values({
    watchlistItemId: site.id, taskId: task.id, checkedAt, method: "assistant", outcome: input.outcome,
    openCount: input.outcome === "checked" ? roles.size : null,
    error: input.outcome === "failed" ? (input.reason?.trim().replace(/[.\s]+$/, "") || "The page could not be read") : null,
    noteMd: input.note?.trim() || null,
  }).returning({ id: watchlistChecks.id });
  const fresh = input.outcome === "checked" ? await upsertRoles(tx, site.id, check.id, checkedAt, [...roles.values()]) : 0;
  await tx.update(watchlistChecks).set({ newCount: input.outcome === "checked" ? fresh : null }).where(eq(watchlistChecks.id, check.id));
  return { outcome: "recorded", check_id: check.id, open: roles.size, new_roles: await rolesFirstSeenBy(tx, check.id, site.label) };
}

export const watchlistDecisionsSchema = z.object({
  decisions: z.array(z.object({
    role_id: z.uuid(),
    decision: z.enum(["saved", "not_fit"]),
    job_id: z.uuid().optional(),
    reason: z.string().max(300).optional(),
  })).min(1).max(200),
});

/** Records what the search decided about Watchlist roles: saved (with the saved job) or not a fit. */
export async function recordWatchlistDecisions(task: TaskRow, input: z.infer<typeof watchlistDecisionsSchema>, tx: Tx) {
  requireWatchlistTask(task);
  const ids = [...new Set(input.decisions.map((decision) => decision.role_id))];
  const roles = new Map((await tx.select().from(watchlistRoles).where(inArray(watchlistRoles.id, ids)).for("update")).map((role) => [role.id, role]));
  const jobIds = [...new Set(input.decisions.flatMap((decision) => decision.job_id ? [decision.job_id] : []))];
  const known = new Set(jobIds.length ? (await tx.select({ id: jobs.id }).from(jobs).where(inArray(jobs.id, jobIds))).map((row) => row.id) : []);
  const result = { recorded: 0, already_decided: 0, unknown_roles: [] as string[], problems: [] as string[] };
  const now = new Date();
  for (const decision of input.decisions) {
    const role = roles.get(decision.role_id);
    if (!role) {
      result.unknown_roles.push(decision.role_id);
      continue;
    }
    if (role.decision !== "pending") {
      result.already_decided += 1;
      continue;
    }
    if (decision.decision === "saved" && (!decision.job_id || !known.has(decision.job_id))) {
      result.problems.push(`${decision.role_id}: saved needs the job_id that save_job returned`);
      continue;
    }
    await tx.update(watchlistRoles).set({
      decision: decision.decision, jobId: decision.decision === "saved" ? decision.job_id : null,
      decisionNote: decision.reason?.trim() || null, decidedAt: now, decidedByTaskId: task.id,
    }).where(and(eq(watchlistRoles.id, role.id), eq(watchlistRoles.decision, "pending")));
    role.decision = decision.decision;
    result.recorded += 1;
  }
  return result;
}

/** Undecided roles still listed at their site's latest good check, oldest first. */
async function rolesToScreen(tx: Tx | Database, limit: number) {
  const stillListed = sql`${watchlistRoles.lastSeenAt} >= coalesce((select max(c.checked_at) from watchlist_checks c where c.watchlist_item_id = ${watchlistRoles.watchlistItemId} and c.outcome = 'checked'), ${watchlistRoles.lastSeenAt})`;
  const [rows, [count]] = await Promise.all([
    tx.select({ role: watchlistRoles, site: watchlistItems.label }).from(watchlistRoles).innerJoin(watchlistItems, eq(watchlistItems.id, watchlistRoles.watchlistItemId))
      .where(and(eq(watchlistRoles.decision, "pending"), stillListed)).orderBy(asc(watchlistRoles.firstSeenAt), asc(watchlistRoles.id)).limit(limit),
    tx.select({ total: sql<number>`count(*)::int` }).from(watchlistRoles).where(and(eq(watchlistRoles.decision, "pending"), stillListed)),
  ]);
  return { roles: rows.map(({ role, site }): RoleForModel => ({ role_id: role.id, site_id: role.watchlistItemId, site, title: role.title, location: role.location, url: role.url })), total: count?.total ?? 0 };
}

/** The Watchlist part of a search's task context, or null when the search does not use it. */
export async function watchlistTaskContext(task: TaskRow, tx: Tx) {
  if (!taskUsesWatchlist(task)) return null;
  const state = serverState(task);
  const sites = frozenWatchlist(task);
  const checks = await tx.select().from(watchlistChecks).where(and(eq(watchlistChecks.taskId, task.id), ne(watchlistChecks.outcome, "not_checked")));
  const recorded = new Set(checks.map((check) => check.watchlistItemId));
  const screen = await rolesToScreen(tx, MAX_ROLES_TO_SCREEN);
  const labels = new Map(sites.map((site) => [site.id, site.label]));
  return {
    prepared: state.prepared,
    // What this search already knows about each site, for an honest summary.
    sites_checked: checks.map((check) => ({
      site: labels.get(check.watchlistItemId) ?? "Removed site",
      read_by: check.method === "full_list" ? "Job Seeker, full list" : "assistant",
      outcome: check.outcome,
      ...(check.outcome === "checked" ? { open_roles: check.openCount, new_roles: check.newCount } : { reason: check.error }),
    })),
    sites_waiting_for_next_search: state.deferredSiteIds.length,
    sites_to_read: sites.filter((site) => state.assistantSiteIds.includes(site.id) && !recorded.has(site.id)).map((site) => ({ site_id: site.id, site: site.label, url: site.url })),
    roles_to_screen: screen.roles,
    roles_waiting_for_later_searches: Math.max(0, screen.total - screen.roles.length),
  };
}

export type WatchlistCoverage = {
  due: number;
  full_lists_read: number;
  read_by_assistant: number;
  failed: number;
  not_checked: number;
  waiting_for_next_search: number;
  new_roles: number;
  saved: number;
  not_fit: number;
  still_to_look_at: number;
};

/**
 * Ends a search's Watchlist work: every frozen site without a check from this
 * search is recorded as not checked, so its row says so, and the search result
 * gets an app-derived summary of what was covered.
 */
export async function finishWatchlistForTask(tx: Tx, task: TaskRow, now = new Date()): Promise<WatchlistCoverage | null> {
  if (!taskUsesWatchlist(task)) return null;
  const sites = frozenWatchlist(task);
  const state = serverState(task);
  const deferred = new Set(state.deferredSiteIds);
  const checks = await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, task.id));
  const checked = new Set(checks.map((check) => check.watchlistItemId));
  const missing = sites.filter((site) => !checked.has(site.id) && !deferred.has(site.id));
  const present = new Set(missing.length ? (await tx.select({ id: watchlistItems.id }).from(watchlistItems).where(inArray(watchlistItems.id, missing.map((site) => site.id)))).map((row) => row.id) : []);
  let notChecked = 0;
  for (const site of missing) {
    if (!present.has(site.id)) continue;
    const method: WatchlistCheckMethod = state.assistantSiteIds.includes(site.id) || !jobBoardFromUrl(site.url) ? "assistant" : "full_list";
    const inserted = await tx.insert(watchlistChecks).values({ watchlistItemId: site.id, taskId: task.id, checkedAt: now, method, outcome: "not_checked" })
      .onConflictDoNothing({ target: [watchlistChecks.taskId, watchlistChecks.watchlistItemId] }).returning({ id: watchlistChecks.id });
    notChecked += inserted.length;
  }
  const [[decided], screen] = await Promise.all([
    tx.select({
      saved: sql<number>`count(*) filter (where ${watchlistRoles.decision} = 'saved')::int`,
      notFit: sql<number>`count(*) filter (where ${watchlistRoles.decision} = 'not_fit')::int`,
    }).from(watchlistRoles).where(eq(watchlistRoles.decidedByTaskId, task.id)),
    rolesToScreen(tx, 0),
  ]);
  return {
    due: sites.length,
    full_lists_read: checks.filter((check) => check.method === "full_list" && check.outcome === "checked").length,
    read_by_assistant: checks.filter((check) => check.method === "assistant" && check.outcome === "checked").length,
    failed: checks.filter((check) => check.outcome === "failed").length,
    not_checked: notChecked + checks.filter((check) => check.outcome === "not_checked").length,
    waiting_for_next_search: deferred.size,
    new_roles: checks.reduce((sum, check) => sum + (check.newCount ?? 0), 0),
    saved: decided?.saved ?? 0,
    not_fit: decided?.notFit ?? 0,
    still_to_look_at: screen.total,
  };
}

type RankedCheckRow = {
  id: string; watchlist_item_id: string; checked_at: string | Date; method: string; outcome: string;
  open_count: number | null; new_count: number | null; error: string | null; note_md: string | null;
  rank: number; good_rank: number | null; good_checks: number;
};

function checkView(row: RankedCheckRow): WatchlistCheckView {
  return {
    id: row.id,
    checkedAt: new Date(row.checked_at),
    method: row.method === "full_list" ? "full_list" : "assistant",
    outcome: row.outcome === "checked" || row.outcome === "failed" ? row.outcome : "not_checked",
    openCount: row.open_count,
    newCount: row.new_count,
    error: row.error,
    noteMd: row.note_md,
  };
}

/** Per Watchlist site: its latest check, its two latest good checks, and what the latest good check turned up. */
export async function getWatchlistChecksBySite(db: Database = getDb()) {
  const ranked = [...await db.execute<RankedCheckRow>(sql`
    select * from (
      select c.id, c.watchlist_item_id, c.checked_at, c.method, c.outcome, c.open_count, c.new_count, c.error, c.note_md,
        row_number() over (partition by c.watchlist_item_id order by c.checked_at desc, c.id desc)::int as rank,
        (case when c.outcome = 'checked' then row_number() over (partition by c.watchlist_item_id, c.outcome = 'checked' order by c.checked_at desc, c.id desc) end)::int as good_rank,
        (count(*) filter (where c.outcome = 'checked') over (partition by c.watchlist_item_id))::int as good_checks
      from watchlist_checks c
    ) ranked where rank = 1 or good_rank <= 2`)];
  const bySite = new Map<string, { latest: WatchlistCheckView | null; latestGood: WatchlistCheckView | null; previousGood: WatchlistCheckView | null; goodChecks: number }>();
  for (const row of ranked) {
    const entry = bySite.get(row.watchlist_item_id) ?? { latest: null, latestGood: null, previousGood: null, goodChecks: 0 };
    entry.goodChecks = row.good_checks;
    if (row.rank === 1) entry.latest = checkView(row);
    if (row.good_rank === 1) entry.latestGood = checkView(row);
    if (row.good_rank === 2) entry.previousGood = checkView(row);
    bySite.set(row.watchlist_item_id, entry);
  }
  const latestGoodIds = [...bySite.values()].flatMap((entry) => entry.latestGood ? [entry.latestGood.id] : []);
  const stillListed = sql`${watchlistRoles.lastSeenAt} >= coalesce((select max(c.checked_at) from watchlist_checks c where c.watchlist_item_id = ${watchlistRoles.watchlistItemId} and c.outcome = 'checked'), ${watchlistRoles.lastSeenAt})`;
  const [saved, notFit, pending] = await Promise.all([
    latestGoodIds.length
      ? db.select({ roleId: watchlistRoles.id, checkId: watchlistRoles.firstCheckId, jobId: jobs.id, title: jobs.title })
        .from(watchlistRoles).innerJoin(jobs, eq(jobs.id, watchlistRoles.jobId))
        .where(and(inArray(watchlistRoles.firstCheckId, latestGoodIds), eq(watchlistRoles.decision, "saved"))).orderBy(asc(jobs.title))
      : Promise.resolve([]),
    latestGoodIds.length
      ? db.select({ checkId: watchlistRoles.firstCheckId, count: sql<number>`count(*)::int` }).from(watchlistRoles)
        .where(and(inArray(watchlistRoles.firstCheckId, latestGoodIds), eq(watchlistRoles.decision, "not_fit"))).groupBy(watchlistRoles.firstCheckId)
      : Promise.resolve([]),
    db.select({ siteId: watchlistRoles.watchlistItemId, count: sql<number>`count(*)::int` }).from(watchlistRoles)
      .where(and(eq(watchlistRoles.decision, "pending"), stillListed)).groupBy(watchlistRoles.watchlistItemId),
  ]);
  return {
    checks: bySite,
    saved: (checkId: string) => saved.filter((row) => row.checkId === checkId).map(({ roleId, jobId, title }) => ({ roleId, jobId, title })),
    notFit: (checkId: string) => notFit.find((row) => row.checkId === checkId)?.count ?? 0,
    pending: (siteId: string) => pending.find((row) => row.siteId === siteId)?.count ?? 0,
  };
}
