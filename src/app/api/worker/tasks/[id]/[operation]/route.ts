import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { agentTasks } from "@/db/schema";
import { completeAgentTask, failAgentTask, recordWorkerContact, renewAgentTaskLease, updateAgentTaskProgress, waitAgentTaskForUser, WORKER_PAUSE_REASONS } from "@/lib/agent-tasks";
import { unauthorized } from "@/lib/api-auth";
import { scheduleNotificationDispatch } from "@/lib/notifications";
import { authenticateWorker, readWorkerJson, workerError, WorkerHttpError } from "@/lib/worker-auth";
import { publicAgentTask } from "@/lib/worker-tasks";
import { prepareWatchlistChecks } from "@/lib/watchlist-checks";
import { updateWebSearch, webSearchUpdateSchema } from "@/lib/web-search-store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The watchlist step reads public job lists; each call stops starting new reads after about ten seconds.
export const maxDuration = 60;
const record = z.record(z.string(), z.unknown());
const inputSchema = z.object({ claim_token: z.string().min(32).max(512), checkpoint: record.optional(), result: z.object({ summary: z.string().min(1).max(100_000) }).catchall(z.unknown()).optional(), error: z.string().min(1).max(10_000).optional(), retryable: z.boolean().optional(), waiting_for_user: z.boolean().optional(), pause_worker: z.enum(WORKER_PAUSE_REASONS).optional(), external_ref: z.string().max(500).optional(), message: z.string().max(2000).optional(), web_search: webSearchUpdateSchema.optional() });
export async function POST(request: Request, context: { params: Promise<{ id: string; operation: string }> }) {
  try {
    const worker = authenticateWorker(request);
    if (!worker) return unauthorized();
    const params = await context.params;
    if (!["renew", "progress", "complete", "fail", "watchlist", "web-search"].includes(params.operation)) return Response.json({ error: "Unknown operation" }, { status: 404 });
    await recordWorkerContact(worker.id, worker.executor);
    const id = z.uuid().parse(params.id);
    const input = inputSchema.parse(await readWorkerJson(request, 200_000));
    const grant = { workerId: worker.id, claimToken: input.claim_token };
    if (params.operation === "renew") {
      const task = await renewAgentTaskLease(id, grant, 120);
      return Response.json({ lease_expires_at: task.leaseExpiresAt });
    }
    if (params.operation === "progress") {
      const task = await getDb().transaction(async (tx) => {
        const updated = await updateAgentTaskProgress(id, grant, { ...input.checkpoint, ...(input.message ? { message: input.message } : {}) }, undefined, tx);
        // A search review keeps no worker-supplied text: an external reference could carry review content.
        const externalRef = updated.kind === "search_review" ? undefined : input.external_ref;
        if (externalRef) await tx.update(agentTasks).set({ externalRef }).where(eq(agentTasks.id, id));
        return { ...updated, ...(externalRef ? { externalRef } : {}) };
      });
      return Response.json({ task: publicAgentTask(task) });
    }
    if (params.operation === "watchlist") {
      // Trusted worker code calls this before the assistant starts; the app reads the full lists itself.
      return Response.json(await prepareWatchlistChecks(id, grant));
    }
    if (params.operation === "web-search") {
      // Trusted worker code reports the live searches it saw; the assistant's own record goes through its task tools.
      if (!input.web_search) throw new WorkerHttpError("web_search is required", 400);
      return Response.json(await updateWebSearch(id, grant, input.web_search));
    }
    if (params.operation === "complete") {
      if (!input.result) throw new WorkerHttpError("result is required", 400);
      const result = await completeAgentTask(id, grant, input.result, undefined, undefined, input.web_search);
      scheduleNotificationDispatch();
      return Response.json({ task: publicAgentTask(result.task), replayed: result.replayed });
    }
    if (params.operation === "fail") {
      if (!input.error) throw new WorkerHttpError("error is required", 400);
      if (input.pause_worker && !input.waiting_for_user) throw new WorkerHttpError("pause_worker requires waiting_for_user", 400);
      const task = input.waiting_for_user
        ? await waitAgentTaskForUser(id, grant, { ...input.checkpoint, message: input.error }, undefined, undefined, { pauseWorker: input.pause_worker, webSearch: input.web_search })
        : await failAgentTask(id, grant, input.error, { retryable: input.retryable ?? false, checkpoint: input.checkpoint, webSearch: input.web_search });
      scheduleNotificationDispatch();
      return Response.json({ task: publicAgentTask(task) });
    }
    return Response.json({ error: "Unknown operation" }, { status: 404 });
  } catch (error) { return workerError(error); }
}
