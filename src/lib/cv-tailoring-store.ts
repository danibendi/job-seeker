import "server-only";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { getDb } from "@/db";
import { cvTailorings, requests } from "@/db/schema";
import { CV_TAILORING_PURPOSE, hasRoleCopy } from "@/lib/cv-tailoring";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/**
 * Serializes everything that can start or publish CV tailoring for one role:
 * Tailor my CV, request and task retries, the worker's save and owner MCP
 * proposals. Take it after the task row (when there is one) and before the
 * request and CV rows. Differently spelled UUIDs share one lock.
 */
export async function lockRoleTailoring(tx: Tx, jobId: string) {
  // Postgres normalizes every accepted UUID spelling (case, hyphens, braces) to one text form.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('cv-tailoring:' || ${jobId}::uuid::text))`);
}

/**
 * Why the role cannot take another tailoring run or proposal, or null. One round
 * per role: an open proposal, a kept role CV or another waiting run already
 * answers it. `requestId` is the caller's own request, which never blocks itself.
 */
export async function roleTailoringBlocker(tx: Tx, jobId: string, options: { requestId?: string | null; ignoreActiveRuns?: boolean } = {}) {
  const tailorings = await tx.select().from(cvTailorings).where(eq(cvTailorings.jobId, jobId));
  if (tailorings.some((tailoring) => (!options.requestId || tailoring.requestId !== options.requestId) && (tailoring.status === "proposed" || hasRoleCopy(tailoring)))) {
    return "This role already has CV changes";
  }
  if (options.ignoreActiveRuns) return null;
  const [active] = await tx.select({ id: requests.id }).from(requests).where(and(
    eq(requests.jobId, jobId), eq(requests.purpose, CV_TAILORING_PURPOSE), inArray(requests.status, ["open", "in_progress"]),
    options.requestId ? ne(requests.id, options.requestId) : undefined,
  )).limit(1);
  return active ? "CV changes for this role are already being prepared" : null;
}
