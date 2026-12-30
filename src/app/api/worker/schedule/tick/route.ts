import { runLinkedinReadTick, runScheduledSearchTick } from "@/lib/agent-tasks";
import { unauthorized } from "@/lib/api-auth";
import { scheduleNotificationDispatch } from "@/lib/notifications";
import { authenticateScheduler, workerError } from "@/lib/worker-auth";
import { publicAgentTask } from "@/lib/worker-tasks";
import { schedulePostingRecheck } from "@/lib/posting-checks";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The posting re-check runs after the response, inside this limit.
export const maxDuration = 60;
export async function POST(request: Request) {
  try {
    if (!authenticateScheduler(request)) return unauthorized();
    const result = await runScheduledSearchTick();
    if (result.created && result.task) schedulePostingRecheck(result.task.id);
    // LinkedIn has its own start, at a different time each day; only its state is reported.
    const linkedin = await runLinkedinReadTick();
    // Saved postings are re-checked before a planned reading as before any
    // search. No task is named, so the reading keeps its drawn start.
    if (linkedin.created && !(result.created && result.task)) schedulePostingRecheck();
    scheduleNotificationDispatch();
    return Response.json({ ...result, ...(result.task ? { task: publicAgentTask(result.task) } : {}), linkedin });
  } catch (error) { return workerError(error); }
}
