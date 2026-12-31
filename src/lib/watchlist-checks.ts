import "server-only";

import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { activityLog, agentTasks, companies, jobs, notificationPreferences, watchlistChecks, watchlistItems, watchlistRoles } from "@/db/schema";
import { sha256OpaqueToken, type AgentTaskGrant } from "@/lib/agent-task-contract";
import { fetchPublicJobList, fetchPublicPageHtml, PublicSourceFetchError } from "@/lib/public-source-fetch";
import { DEFAULT_TIME_ZONE, isValidTimeZone } from "@/lib/time";
import { assistantRoleId, comparableTitle, companyMatchesSite, titleOnlyRoleId, isLinkedInUrl, jobBoardFromUrl, jobBoardsFromHtml, JobListFormatError, listCoverageGap, MAX_BOARDS_PER_PAGE, parseJobList, type FullListSystem, type JobBoard, type ListedRole } from "@/lib/watchlist-sources";
import { isWatchlistSiteDue, watchlistSearchState, type WatchlistCadence, type WatchlistCheckMethod, type WatchlistCheckView } from "@/lib/watchlist-status";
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
/** Undecided roles one read of a search's context hands over, not a total for the search: a site report adds that site's new roles. */
export const MAX_ROLES_TO_SCREEN = 80;
/** Roles the assistant may report from one page. */
export const MAX_ASSISTANT_ROLES = 300;
const PREPARE_START_BUDGET_MS = 10_000;
const SITE_DEADLINE_MS = 15_000;
const SITE_CONCURRENCY = 4;
const ROLE_BATCH = 500;

export type FrozenWatchlistSite = { id: string; label: string; url: string; cadence: WatchlistCadence };
/** Only site IDs travel with the search; addresses stay in the app and reach the model only through sites_to_read. */
export type WatchlistTaskPayload = { schemaVersion: 1; frozenAt: string; dueSiteIds: string[] };
type WatchlistServerState = { prepared: boolean; assistantSiteIds: string[]; deferredSiteIds: string[] };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function taskUsesWatchlist(task: Pick<TaskRow, "kind" | "payload">) {
  return task.kind === "search" && Array.isArray(task.payload.sources) && task.payload.sources.includes(WATCHLIST_SOURCE);
}

export function frozenSiteIds(task: Pick<TaskRow, "payload">): string[] {
  const parsed = z.array(z.uuid()).max(MAX_WATCHLIST_SITES_PER_SEARCH).safeParse(asRecord(task.payload.watchlist).dueSiteIds);
  return parsed.success ? parsed.data : [];
}

/**
 * The frozen sites that still exist, in frozen order. With `lock`, the rows are
 * held (key share) so a site cannot be deleted while checks for it are written.
 */
async function loadFrozenSites(store: Tx | Database, task: Pick<TaskRow, "payload">, lock = false): Promise<FrozenWatchlistSite[]> {
  const ids = frozenSiteIds(task);
  if (!ids.length) return [];
  const query = store.select({ id: watchlistItems.id, label: watchlistItems.label, url: watchlistItems.url, cadence: watchlistItems.cadence })
    .from(watchlistItems).where(inArray(watchlistItems.id, ids));
  const rows = lock ? await query.for("key share") : await query;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

function serverState(task: Pick<TaskRow, "checkpoint">): WatchlistServerState {
  const state = asRecord(asRecord(task.checkpoint._server).watchlist);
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

/** Each site's last successful check and last attempt of any outcome. */
async function lastChecks(tx: Tx | Database) {
  const rows = await tx.select({
    id: watchlistChecks.watchlistItemId,
    good: sql<Date | null>`max(${watchlistChecks.checkedAt}) filter (where ${watchlistChecks.outcome} = 'checked')`,
    // A site skipped for lack of room in a search was not tried, so it keeps its place in line.
    attempted: sql<Date | null>`max(${watchlistChecks.checkedAt}) filter (where ${watchlistChecks.outcome} <> 'deferred')`,
  }).from(watchlistChecks).groupBy(watchlistChecks.watchlistItemId);
  return new Map(rows.map((row) => [row.id, { good: row.good ? new Date(row.good) : null, attempted: row.attempted ? new Date(row.attempted) : null }]));
}

/**
 * The Watchlist sites a new search checks: every site whose cadence has passed
 * (a new site at once), oldest check first, LinkedIn links skipped. The list is
 * frozen into the search so a retry or a later edit cannot change what it covers.
 */
export async function freezeDueWatchlistSites(tx: Tx, now = new Date()): Promise<WatchlistTaskPayload> {
  const [items, checks, timeZone] = await Promise.all([
    tx.select().from(watchlistItems).orderBy(asc(watchlistItems.label)),
    lastChecks(tx),
    storeTimeZone(tx),
  ]);
  // Least recently tried first, so sites that keep failing cannot hold every place.
  const due = items.flatMap((item) => {
    if (isLinkedInUrl(item.url) || !/^https?:\/\//i.test(item.url)) return [];
    const app = checks.get(item.id);
    const lastGood = item.lastCheckedAt && (!app?.good || item.lastCheckedAt > app.good) ? item.lastCheckedAt : app?.good ?? null;
    const attempted = Math.max(app?.attempted?.getTime() ?? 0, item.lastCheckedAt?.getTime() ?? 0);
    return isWatchlistSiteDue(lastGood, item.cadence, now, timeZone) ? [{ item, attempted }] : [];
  }).sort((left, right) => left.attempted - right.attempted);
  return { schemaVersion: 1, frozenAt: now.toISOString(), dueSiteIds: due.slice(0, MAX_WATCHLIST_SITES_PER_SEARCH).map(({ item }) => item.id) };
}

export function activeGrant(taskId: string, grant: AgentTaskGrant, now: Date) {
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
  if (UNSAFE_ADDRESS.test(message)) return "The address cannot be read safely";
  return "The site didn't answer";
}

/** Guard refusals about the address itself: such a site is never handed to the assistant either. */
const UNSAFE_ADDRESS = /public addresses|public DNS|HTTPS on port 443|URL is invalid|too long/i;

type SiteResult =
  | { siteId: string; method: "assistant"; error?: string; checkedAt?: Date }
  // `gap` says what was not read; a list with a gap is recorded but never called complete.
  | { siteId: string; method: "full_list"; system: FullListSystem; roles: ListedRole[]; gap: string | null; checkedAt: Date }
  | { siteId: string; method: "full_list"; system: FullListSystem; error: string; checkedAt: Date };

async function readSite(site: FrozenWatchlistSite): Promise<SiteResult> {
  const deadline = Date.now() + SITE_DEADLINE_MS;
  const direct = jobBoardFromUrl(site.url);
  let boards: JobBoard[] = direct ? [direct] : [];
  if (!direct) {
    // A careers page that links to or embeds full-list boards is read as those boards.
    try {
      const page = await fetchPublicPageHtml(site.url, Math.min(deadline, Date.now() + 10_000));
      // Every board found counts towards completeness; only the reads are capped below.
      boards = jobBoardsFromHtml(page.html, page.finalUrl);
    } catch (error) {
      if (!(error instanceof PublicSourceFetchError)) throw error;
      // An address that does not exist cannot be read by anyone, and one the guards
      // refuse is not handed to the assistant's browser either.
      if (/could not be resolved/.test(error.message)) return { siteId: site.id, method: "assistant", error: "The site's address was not found", checkedAt: new Date() };
      if (UNSAFE_ADDRESS.test(error.message)) return { siteId: site.id, method: "assistant", error: "The address cannot be read safely", checkedAt: new Date() };
    }
  }
  if (!boards.length) return { siteId: site.id, method: "assistant" };
  const read = boards.slice(0, MAX_BOARDS_PER_PAGE);
  const roles: ListedRole[] = [];
  let unreadable = 0;
  let failedBoards = 0;
  let firstError: unknown = null;
  for (const board of read) {
    try {
      const list = parseJobList(board.system, await fetchPublicJobList(board.listUrl, deadline));
      // IDs are kept per list, so two boards on one page cannot collide.
      roles.push(...list.roles.map((role) => ({ ...role, externalId: `${board.key}:${role.externalId}` })));
      unreadable += list.unreadable;
    } catch (error) {
      if (!(error instanceof PublicSourceFetchError) && !(error instanceof JobListFormatError)) throw error;
      failedBoards += 1;
      firstError ??= error;
    }
  }
  if (failedBoards === read.length) return { siteId: site.id, method: "full_list", system: read[0].system, error: listFailureReason(firstError), checkedAt: new Date() };
  return { siteId: site.id, method: "full_list", system: read[0].system, roles, gap: listCoverageGap(boards.length, read.length, failedBoards, unreadable), checkedAt: new Date() };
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
 * A Watchlist role whose link is already a saved job needs no screening: it is
 * linked to that job as saved, so a role seen on two sources is saved once.
 */
export async function linkSavedWatchlistRoles(tx: Tx, scope: { siteId?: string; url?: string }, taskId: string | null, now = new Date()) {
  const linked = await tx.update(watchlistRoles).set({ decision: "saved", jobId: sql`${jobs.id}`, decisionNote: "Already saved", decidedAt: now, decidedByTaskId: taskId })
    .from(jobs)
    .where(and(
      eq(watchlistRoles.decision, "pending"),
      eq(jobs.url, watchlistRoles.url),
      // A role reported by title only carries its site's address, not a vacancy link.
      sql`${watchlistRoles.externalId} not like 'title:%'`,
      scope.siteId ? eq(watchlistRoles.watchlistItemId, scope.siteId) : undefined,
      scope.url ? eq(watchlistRoles.url, scope.url) : undefined,
    )).returning({ id: watchlistRoles.id });
  return linked.length;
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
  const empty = { full_list_checked: 0, partly_read: 0, failed: 0, assistant_sites: 0, deferred: 0, remaining: 0 };
  if (!taskUsesWatchlist(task)) return empty;
  const sites = await loadFrozenSites(db, task);
  const settled = settledSiteIds(await db.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, task.id)), task.startedAt);
  const state = serverState(task);
  const classified = new Set([...state.assistantSiteIds, ...state.deferredSiteIds]);
  const queue = sites.filter((site) => !settled.has(site.id) && !classified.has(site.id));

  const started = Date.now();
  const results: Array<SiteResult & { order: number }> = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SITE_CONCURRENCY, queue.length) }, async () => {
    while (next < queue.length && Date.now() - started < PREPARE_START_BUDGET_MS) {
      const order = next++;
      results.push({ ...await readSite(queue[order]), order });
    }
  }));
  // Assistant places go in the frozen order (least recently tried first), not in the order reads finished.
  results.sort((left, right) => left.order - right.order);

  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(agentTasks).where(activeGrant(taskId, grant, new Date())).limit(1).for("update");
    if (!current) throw new WorkerHttpError("Task claim is invalid or expired", 403);
    // The row lock can wait; the attempt must still hold its lease once it is acquired.
    const [lease] = await tx.select({ live: sql<boolean>`${agentTasks.leaseExpiresAt} > clock_timestamp()` }).from(agentTasks).where(eq(agentTasks.id, current.id));
    if (!lease?.live) throw new WorkerHttpError("Task claim is invalid or expired", 403);
    const writeNow = new Date();
    const siteIds = results.map((result) => result.siteId);
    // Held until commit, so the owner cannot remove a site while its check is written.
    const existing = new Set((await loadFrozenSites(tx, current, true)).map((site) => site.id));
    // Reconcile with what a concurrent call may have written meanwhile.
    const checks = await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, current.id));
    const settledNow = settledSiteIds(checks, current.startedAt);
    const stale = checks.filter((check) => !settledNow.has(check.watchlistItemId) && siteIds.includes(check.watchlistItemId)).map((check) => check.id);
    // A failed or "not checked" result from an earlier attempt is replaced by this one.
    if (stale.length) await tx.delete(watchlistChecks).where(inArray(watchlistChecks.id, stale));
    const latest = serverState(current);
    const assistant = [...latest.assistantSiteIds];
    const deferred = [...latest.deferredSiteIds];
    let newRoles = 0;
    let fullLists = 0;
    let partLists = 0;
    let failed = 0;
    const record = async (values: typeof watchlistChecks.$inferInsert) => (await tx.insert(watchlistChecks).values(values)
      .onConflictDoNothing({ target: [watchlistChecks.taskId, watchlistChecks.watchlistItemId] }).returning({ id: watchlistChecks.id }))[0];
    for (const result of results) {
      if (!existing.has(result.siteId) || settledNow.has(result.siteId)) continue;
      if (result.method === "assistant" && !result.error) {
        if (assistant.includes(result.siteId) || deferred.includes(result.siteId)) continue;
        if (assistant.length < MAX_ASSISTANT_SITES_PER_SEARCH) assistant.push(result.siteId);
        else deferred.push(result.siteId);
        continue;
      }
      // A site this call recorded is no longer the assistant's to read.
      for (const list of [assistant, deferred]) if (list.includes(result.siteId)) list.splice(list.indexOf(result.siteId), 1);
      if (result.method === "assistant" || "error" in result) {
        const check = await record({
          watchlistItemId: result.siteId, taskId: current.id, checkedAt: result.checkedAt ?? writeNow, method: result.method,
          jobSystem: result.method === "full_list" ? result.system : null, outcome: "failed", error: result.error,
        });
        if (check) failed += 1;
        continue;
      }
      const check = await record({
        watchlistItemId: result.siteId, taskId: current.id, checkedAt: result.checkedAt, method: "full_list", jobSystem: result.system,
        outcome: "checked", complete: result.gap === null, openCount: result.roles.length, error: result.gap,
      });
      if (!check) continue;
      const fresh = await upsertRoles(tx, result.siteId, check.id, result.checkedAt, result.roles);
      await tx.update(watchlistChecks).set({ newCount: fresh }).where(eq(watchlistChecks.id, check.id));
      await linkSavedWatchlistRoles(tx, { siteId: result.siteId }, current.id, writeNow);
      if (result.gap === null) fullLists += 1;
      else partLists += 1;
      newRoles += fresh;
    }
    const after = settledSiteIds(await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, current.id)), current.startedAt);
    const remaining = sites.filter((site) => existing.has(site.id) && !after.has(site.id) && !assistant.includes(site.id) && !deferred.includes(site.id)).length;
    const server = asRecord(current.checkpoint._server);
    await tx.update(agentTasks).set({
      checkpoint: { ...current.checkpoint, _server: { ...server, watchlist: { prepared: remaining === 0, assistantSiteIds: assistant, deferredSiteIds: deferred } } },
      updatedAt: writeNow,
    }).where(eq(agentTasks.id, current.id));
    if (fullLists || partLists || failed) {
      const parts = [
        ...(fullLists ? [`Read ${fullLists} Watchlist ${fullLists === 1 ? "site" : "sites"} in full`] : []),
        ...(partLists ? [`read ${partLists} only in part`] : []),
        ...(fullLists || partLists ? [`${newRoles} new ${newRoles === 1 ? "role" : "roles"}`] : []),
        ...(failed ? [`${failed} Watchlist ${failed === 1 ? "site" : "sites"} could not be read`] : []),
      ];
      const message = `${parts.join("; ")}.`;
      await tx.insert(activityLog).values({
        actor: "system", type: "watchlist_checked", message: message[0].toUpperCase() + message.slice(1),
        payload: { task_id: current.id, full_list_checked: fullLists, partly_read: partLists, failed, new_roles: newRoles },
      });
    }
    // Role writes can wait on other transactions; never commit for an attempt whose lease ran out meanwhile.
    const [stillLive] = await tx.select({ live: sql<boolean>`${agentTasks.leaseExpiresAt} > clock_timestamp()` }).from(agentTasks).where(eq(agentTasks.id, current.id));
    if (!stillLive?.live) throw new WorkerHttpError("Task claim is invalid or expired", 403);
    return { full_list_checked: fullLists, partly_read: partLists, failed, assistant_sites: assistant.length, deferred: deferred.length, remaining };
  });
}

/**
 * Sites this search has finished with: a successful check from any attempt, or
 * any result from the current attempt. Failures and "not checked" results from
 * an earlier attempt are tried again.
 */
function settledSiteIds(checks: Array<typeof watchlistChecks.$inferSelect>, attemptStartedAt: Date | null) {
  return new Set(checks.filter((check) => check.outcome === "checked" || (attemptStartedAt !== null && check.checkedAt >= attemptStartedAt && check.outcome !== "not_checked" && check.outcome !== "deferred"))
    .map((check) => check.watchlistItemId));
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
  // Held until commit, so the site cannot be removed while its check is written.
  const [site] = await tx.select().from(watchlistItems).where(eq(watchlistItems.id, input.site_id)).limit(1).for("key share");
  if (!site) throw new WorkerHttpError("This site is no longer on the Watchlist", 409);
  const [previous] = await tx.select().from(watchlistChecks).where(and(eq(watchlistChecks.taskId, task.id), eq(watchlistChecks.watchlistItemId, site.id))).limit(1);
  if (previous && !settledSiteIds([previous], task.startedAt).has(site.id)) await tx.delete(watchlistChecks).where(eq(watchlistChecks.id, previous.id));
  else if (previous) return { outcome: "already_recorded", check_id: previous.id, new_roles: await rolesFirstSeenBy(tx, previous.id, site.label) };
  const checkedAt = new Date();
  const roles = new Map<string, { externalId: string; title: string; location: string | null; url: string }>();
  if (input.outcome === "checked") {
    for (const role of input.roles) {
      // PostgreSQL text cannot hold NUL; such a role is left out rather than failing the report.
      if ([role.title, role.url ?? "", role.location ?? ""].some((value) => value.includes("\u0000"))) continue;
      const title = role.title.replace(/\s+/g, " ").trim().slice(0, 500);
      const location = role.location?.replace(/\s+/g, " ").trim().slice(0, 1_000) || null;
      if (role.url && isLinkedInUrl(role.url)) continue;
      // A page whose links the assistant cannot see still lists titles: such a role is
      // known by its title and place, and points at the site until a search finds its page.
      const link = role.url ? assistantRoleId(role.url) : null;
      const externalId = link ?? titleOnlyRoleId(title, location);
      if (roles.has(externalId)) continue;
      roles.set(externalId, { externalId, title, location, url: link ?? assistantRoleId(site.url) ?? site.url });
    }
  }
  const [check] = await tx.insert(watchlistChecks).values({
    watchlistItemId: site.id, taskId: task.id, checkedAt, method: "assistant", outcome: input.outcome,
    openCount: input.outcome === "checked" ? roles.size : null,
    error: input.outcome === "failed" ? (input.reason?.replaceAll("\u0000", "").trim().replace(/[.\s]+$/, "") || "The page could not be read") : null,
    noteMd: input.note?.replaceAll("\u0000", "").trim() || null,
  }).returning({ id: watchlistChecks.id });
  const fresh = input.outcome === "checked" ? await upsertRoles(tx, site.id, check.id, checkedAt, [...roles.values()]) : 0;
  await tx.update(watchlistChecks).set({ newCount: input.outcome === "checked" ? fresh : null }).where(eq(watchlistChecks.id, check.id));
  if (input.outcome === "checked") await linkSavedWatchlistRoles(tx, { siteId: site.id }, task.id, checkedAt);
  const newRoles = await rolesFirstSeenBy(tx, check.id, site.label);
  await requireLiveLease(tx, task.id);
  return { outcome: "recorded", check_id: check.id, open: roles.size, new_roles: newRoles };
}

export const watchlistDecisionsSchema = z.object({
  decisions: z.array(z.object({
    role_id: z.uuid(),
    decision: z.enum(["saved", "not_fit"]),
    job_id: z.uuid().optional(),
    reason: z.string().max(300).optional(),
  })).min(1).max(200),
});

/** Jobs save_job returned to this search, created or already known; a "saved" decision must name one. */
export function searchJobIds(task: Pick<TaskRow, "checkpoint">) {
  const ids = asRecord(task.checkpoint._server).searchJobIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export async function rememberSearchJob(tx: Tx, task: TaskRow, jobId: string) {
  const known = searchJobIds(task);
  if (known.includes(jobId)) return;
  const server = asRecord(task.checkpoint._server);
  // Keep the in-memory row current for any later write in this transaction.
  task.checkpoint = { ...task.checkpoint, _server: { ...server, searchJobIds: [...known, jobId].slice(-500) } };
  await tx.update(agentTasks).set({ checkpoint: task.checkpoint, updatedAt: new Date() }).where(eq(agentTasks.id, task.id));
}

/** Waiting on row locks can outlast the lease; never commit for an expired attempt. */
export async function requireLiveLease(tx: Tx, taskId: string) {
  const [lease] = await tx.select({ live: sql<boolean>`${agentTasks.leaseExpiresAt} > clock_timestamp()` }).from(agentTasks).where(eq(agentTasks.id, taskId));
  if (!lease?.live) throw new WorkerHttpError("Task claim is invalid or expired", 403);
}

/** A vacancy link without its fragment, tracking parameters or trailing slash. */
function canonicalLink(value: string) {
  return assistantRoleId(value) ?? value;
}

/** Records what the search decided about Watchlist roles: saved (with the saved job) or not a fit. */
export async function recordWatchlistDecisions(task: TaskRow, input: z.infer<typeof watchlistDecisionsSchema>, tx: Tx) {
  requireWatchlistTask(task);
  const ids = [...new Set(input.decisions.map((decision) => decision.role_id))];
  const roles = new Map((await tx.select().from(watchlistRoles).where(inArray(watchlistRoles.id, ids)).for("update")).map((role) => [role.id, role]));
  const jobIds = [...new Set(input.decisions.flatMap((decision) => decision.job_id ? [decision.job_id] : []))];
  const savedJobs = new Map(jobIds.length ? (await tx.select({ id: jobs.id, url: jobs.url, title: jobs.title, company: companies.name }).from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId)).where(inArray(jobs.id, jobIds))).map((row) => [row.id, row]) : []);
  const siteIds = [...new Set([...roles.values()].map((role) => role.watchlistItemId))];
  const sites = new Map(siteIds.length ? (await tx.select({ id: watchlistItems.id, label: watchlistItems.label, url: watchlistItems.url }).from(watchlistItems)
    .where(inArray(watchlistItems.id, siteIds))).map((row) => [row.id, row]) : []);
  const savedBySearch = new Set(searchJobIds(task));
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
    // A saved role names a job with the role's own vacancy link, or a job save_job
    // returned to this search under the role's own title. Any job this search saved is not enough.
    // A role with its own link matches only that vacancy. A role known by title
    // only matches a job this search saved with that title at the site's employer.
    const job = decision.job_id ? savedJobs.get(decision.job_id) : undefined;
    const titleOnly = role.externalId.startsWith("title:");
    const sameLink = job !== undefined && !titleOnly && canonicalLink(job.url) === canonicalLink(role.url);
    const site = sites.get(role.watchlistItemId);
    const sameRole = job !== undefined && titleOnly && savedBySearch.has(job.id) && comparableTitle(job.title) === comparableTitle(role.title)
      && site !== undefined && companyMatchesSite(job.company, site);
    if (decision.decision === "saved" && !sameLink && !sameRole) {
      result.problems.push(`${decision.role_id}: saved needs the job_id that save_job returned for this role (its link or its title)`);
      continue;
    }
    await tx.update(watchlistRoles).set({
      decision: decision.decision, jobId: decision.decision === "saved" ? decision.job_id : null,
      decisionNote: decision.reason?.trim() || null, decidedAt: now, decidedByTaskId: task.id,
    }).where(and(eq(watchlistRoles.id, role.id), eq(watchlistRoles.decision, "pending")));
    role.decision = decision.decision;
    result.recorded += 1;
  }
  await requireLiveLease(tx, task.id);
  return result;
}

/**
 * Undecided roles, oldest first. A role missing from a site's latest complete list
 * has left it; a partial list or an assistant's reading may miss roles, so neither retires one.
 */
async function rolesToScreen(tx: Tx | Database, limit: number) {
  const stillListed = sql`${watchlistRoles.lastSeenAt} >= coalesce((select max(c.checked_at) from watchlist_checks c where c.watchlist_item_id = ${watchlistRoles.watchlistItemId} and c.outcome = 'checked' and c.complete), ${watchlistRoles.lastSeenAt})`;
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
  const sites = await loadFrozenSites(tx, task);
  const allChecks = await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, task.id));
  const recorded = settledSiteIds(allChecks, task.startedAt);
  const checks = allChecks.filter((check) => recorded.has(check.watchlistItemId));
  const screen = await rolesToScreen(tx, MAX_ROLES_TO_SCREEN);
  const labels = new Map(sites.map((site) => [site.id, site.label]));
  return {
    prepared: state.prepared,
    // What this search already knows about each site, for an honest summary.
    sites_checked: checks.map((check) => ({
      site: labels.get(check.watchlistItemId) ?? "Removed site",
      read_by: check.method === "assistant" ? "assistant" : check.complete ? "Job Seeker, complete list" : "Job Seeker, list read in part",
      outcome: check.outcome,
      ...(check.outcome === "checked" ? { open_roles: check.openCount, new_roles: check.newCount } : { reason: check.error }),
    })),
    sites_waiting_for_next_search: state.deferredSiteIds.length,
    sites_to_read: sites.filter((site) => state.assistantSiteIds.includes(site.id) && !recorded.has(site.id)).map((site) => ({ site_id: site.id, site: site.label, url: site.url })),
    roles_to_screen: screen.roles,
    roles_waiting_for_later_searches: Math.max(0, screen.total - screen.roles.length),
  };
}

/** Whether a search has Watchlist sites or roles its assistant still has to look at. */
export async function watchlistWaits(task: TaskRow, tx: Tx) {
  const context = await watchlistTaskContext(task, tx);
  return context !== null && context.sites_to_read.length + context.roles_to_screen.length > 0;
}

export type WatchlistCoverage = {
  due: number;
  /** Frozen with the search but removed from the Watchlist before it ended. */
  removed: number;
  full_lists_read: number;
  partly_read: number;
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
  // Held until commit, so a site removed meanwhile cannot fail the search's terminal write.
  const sites = await loadFrozenSites(tx, task, true);
  const state = serverState(task);
  const deferred = new Set(state.deferredSiteIds);
  const existing = await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, task.id));
  const checked = new Set(existing.map((check) => check.watchlistItemId));
  for (const site of sites.filter((entry) => !checked.has(entry.id))) {
    // A site left for lack of room says so; any other unchecked site shows as not checked.
    const method: WatchlistCheckMethod = state.assistantSiteIds.includes(site.id) || deferred.has(site.id) || !jobBoardFromUrl(site.url) ? "assistant" : "full_list";
    await tx.insert(watchlistChecks).values({ watchlistItemId: site.id, taskId: task.id, checkedAt: now, method, outcome: deferred.has(site.id) ? "deferred" : "not_checked" })
      .onConflictDoNothing({ target: [watchlistChecks.taskId, watchlistChecks.watchlistItemId] });
  }
  const checks = await tx.select().from(watchlistChecks).where(eq(watchlistChecks.taskId, task.id));
  const [[decided], screen] = await Promise.all([
    tx.select({
      saved: sql<number>`count(*) filter (where ${watchlistRoles.decision} = 'saved')::int`,
      notFit: sql<number>`count(*) filter (where ${watchlistRoles.decision} = 'not_fit')::int`,
    }).from(watchlistRoles).where(eq(watchlistRoles.decidedByTaskId, task.id)),
    rolesToScreen(tx, 0),
  ]);
  return {
    due: sites.length,
    removed: frozenSiteIds(task).length - sites.length,
    full_lists_read: checks.filter((check) => check.method === "full_list" && check.outcome === "checked" && check.complete).length,
    partly_read: checks.filter((check) => check.method === "full_list" && check.outcome === "checked" && !check.complete).length,
    read_by_assistant: checks.filter((check) => check.method === "assistant" && check.outcome === "checked").length,
    failed: checks.filter((check) => check.outcome === "failed").length,
    not_checked: checks.filter((check) => check.outcome === "not_checked").length,
    waiting_for_next_search: checks.filter((check) => check.outcome === "deferred").length,
    new_roles: checks.reduce((sum, check) => sum + (check.newCount ?? 0), 0),
    saved: decided?.saved ?? 0,
    not_fit: decided?.notFit ?? 0,
    still_to_look_at: screen.total,
  };
}

type RankedCheckRow = {
  id: string; watchlist_item_id: string; checked_at: string | Date; method: string; outcome: string; complete: boolean;
  open_count: number | null; new_count: number | null; error: string | null; note_md: string | null;
  rank: number; good_rank: number | null; good_checks: number;
};

function checkView(row: RankedCheckRow): WatchlistCheckView {
  return {
    id: row.id,
    checkedAt: new Date(row.checked_at),
    method: row.method === "full_list" ? "full_list" : "assistant",
    outcome: row.outcome === "checked" || row.outcome === "failed" || row.outcome === "deferred" ? row.outcome : "not_checked",
    complete: row.complete === true,
    openCount: row.open_count,
    newCount: row.new_count,
    error: row.error,
    noteMd: row.note_md,
  };
}

/** What the unfinished searches that read Watchlist sites are doing now (see watchlistSearchState). */
export async function getWatchlistSearchState(db: Database = getDb(), now = new Date()) {
  const open = await db.select({ kind: agentTasks.kind, payload: agentTasks.payload, status: agentTasks.status, leaseExpiresAt: agentTasks.leaseExpiresAt }).from(agentTasks)
    .where(and(eq(agentTasks.kind, "search"), inArray(agentTasks.status, ["queued", "running"])));
  return watchlistSearchState(open.filter(taskUsesWatchlist), now);
}

/** Per Watchlist site: its latest check, its two latest good checks, and what the latest good check turned up. */
export async function getWatchlistChecksBySite(db: Database = getDb()) {
  const ranked = [...await db.execute<RankedCheckRow>(sql`
    select * from (
      select c.id, c.watchlist_item_id, c.checked_at, c.method, c.outcome, c.complete, c.open_count, c.new_count, c.error, c.note_md,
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
  const stillListed = sql`${watchlistRoles.lastSeenAt} >= coalesce((select max(c.checked_at) from watchlist_checks c where c.watchlist_item_id = ${watchlistRoles.watchlistItemId} and c.outcome = 'checked' and c.complete), ${watchlistRoles.lastSeenAt})`;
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
