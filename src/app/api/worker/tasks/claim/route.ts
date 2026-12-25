import { decideAgentTaskClaim } from "@/lib/agent-tasks";
import { AGENT_TASK_KINDS } from "@/lib/agent-task-contract";
import { scheduleNotificationDispatch } from "@/lib/notifications";
import { unauthorized } from "@/lib/api-auth";
import { authenticateWorker, readWorkerJson, workerError } from "@/lib/worker-auth";
import { z } from "zod";
import { publicAgentTask } from "@/lib/worker-tasks";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  try {
    const worker = authenticateWorker(request);
    if (!worker) return unauthorized();
    const body = z.object({ kinds: z.array(z.enum(AGENT_TASK_KINDS)).min(1).max(AGENT_TASK_KINDS.length).optional() }).parse(await readWorkerJson(request));
    const { claim: grant, pause } = await decideAgentTaskClaim({ workerId: worker.id, executor: worker.executor, kinds: body.kinds, leaseSeconds: 120 });
    // Workers poll here, so this also sends a search summary whose scoring wait ran out.
    scheduleNotificationDispatch();
    if (!grant) {
      // Report the pause the claim decision saw, not a later reread.
      return Response.json(pause ? { task: null, worker_paused: { reason: pause.reason, paused_at: pause.pausedAt } } : { task: null });
    }
    return Response.json({ task: publicAgentTask(grant.task), claim_token: grant.claimToken, lease_expires_at: grant.task.leaseExpiresAt, heartbeat_interval_seconds: 30 });
  } catch (error) { return workerError(error); }
}
