import { and, eq, gt } from "drizzle-orm";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { getDb } from "@/db";
import { agentTasks } from "@/db/schema";
import { recordWorkerContact } from "@/lib/agent-tasks";
import { unauthorized } from "@/lib/api-auth";
import { sha256OpaqueToken } from "@/lib/agent-task-contract";
import { bearerToken, readWorkerJson, WorkerHttpError, workerError } from "@/lib/worker-auth";
import { TASK_CONTEXT_SECTION_NAMES } from "@/lib/agent-task-context";
import { toolInputLimit } from "@/lib/mcp-limits";
import { PublicSourceFetchError, verifyPublicSource } from "@/lib/public-source-fetch";
import { authorizeTaskClaim, cvTailoringSaveSchema, discoveredJobSchema, finishLinkedinEvaluation, saveCvTailoring, getTaskContext, getTaskContextSection, linkedinEvaluationSchema, publicDiscoveredJobSchema, requireTaskKind, saveDiscoveredJob, storePublicSourceReceipt, taskIdentitySchema, taskSavesPublicVacancies, withTask, type TaskPrincipal } from "@/lib/task-capabilities";
import { recordAssistantSiteCheck, recordWatchlistDecisions, watchlistDecisionsSchema, watchlistSiteCheckSchema } from "@/lib/watchlist-checks";
import { recordWebSearch, webSearchRecordSchema } from "@/lib/web-search-store";
import { linkedinIngestBatchSchema } from "@/lib/linkedin-ingestion";
import { linkedinScanDetailsSchema, linkedinScanPageSchema, linkedinScanPlanSchema, linkedinScanStopSchema, linkedinSigninFinishSchema } from "@/lib/linkedin-scan-contract";
import { getOrCreateLinkedinScanState, recordLinkedinScanDetails, recordLinkedinScanPage, recordLinkedinScanStop } from "@/lib/linkedin-scan";
import { ingestLinkedinBatch, lookupLinkedinJobs } from "@/lib/linkedin-store";
import { scheduleNotificationDispatch } from "@/lib/notifications";
import { REVIEW_FIELDS, REVIEW_LIMITS } from "@/lib/search-review";
import { submitSearchReviewProposal, submitSearchReviewQuestions } from "@/lib/search-review-store";
import { finishLinkedinSignin, openLinkedinSignin, withoutSigninSecrets } from "@/lib/linkedin-connection-store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
async function authorized(request: Request) {
  try {
    const token = bearerToken(request);
    if (!token) return unauthorized();
    const principal: TaskPrincipal = { token };
    {
      const [task] = await getDb().select({ id: agentTasks.id, claimedBy: agentTasks.claimedBy, executor: agentTasks.executor }).from(agentTasks).where(and(eq(agentTasks.claimTokenHash, sha256OpaqueToken(token)), eq(agentTasks.status, "running"), gt(agentTasks.leaseExpiresAt, new Date()))).limit(1);
      if (!task) return unauthorized();
      if (task.claimedBy && task.executor !== "unassigned") await recordWorkerContact(task.claimedBy, task.executor);
    }
    // Bound before the MCP SDK parses the body. Never log request bodies or bearer credentials.
    let bounded = request;
    if (request.method === "POST") bounded = new Request(request.url, { method: "POST", headers: request.headers, signal: request.signal, body: JSON.stringify(await readWorkerJson(request)) });
    const handler = createMcpHandler((server) => {
      server.registerTool("get_task_context", { description: "Load this task's durable checkpoint, current policy, evidence and relevant candidate context. A large response returns a versioned semantic-section manifest; retrieve its applicable sections with get_task_context_section before acting.", inputSchema: taskIdentitySchema }, async (input) => result(await withTask(input, principal, getTaskContext)));
      server.registerTool("get_task_context_section", {
        description: "Read a chunk from a versioned large task context. Omit item_index on an items section to page its bounded item index, select applicable items by index, or set whole_section to read every item in bounded chunks. Follow every next_cursor. A context-version conflict requires reloading get_task_context.",
        inputSchema: z.object({
          context_version: z.string().length(64),
          section: z.enum(TASK_CONTEXT_SECTION_NAMES),
          item_index: z.number().int().min(0).optional(),
          whole_section: z.boolean().optional(),
          cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        }).safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => getTaskContextSection(task, input, tx))));
      server.registerTool("submit_search_review_questions", {
        description: `For a search_review task in its questions phase: save ${REVIEW_LIMITS.minQuestions} to ${REVIEW_LIMITS.maxQuestions} tap questions for the owner. Each has a lowercase id, short text, choice one or many, and 2 to ${REVIEW_LIMITS.maxOptions} short options. Changes no settings.`,
        inputSchema: z.object({
          questions: z.array(z.object({
            id: z.string().max(40),
            text: z.string().max(300),
            choice: z.enum(["one", "many"]),
            options: z.array(z.string().max(80)).max(REVIEW_LIMITS.maxOptions),
          })).max(REVIEW_LIMITS.maxQuestions),
        }).safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => submitSearchReviewQuestions(task, input.questions, tx))));
      server.registerTool("submit_search_review_proposal", {
        description: "For a search_review task in its proposal phase: save proposed setting changes for the owner to accept or skip. Each change names one field, its complete new value and a one-line reason. Values are validated with the Settings rules and limits; values equal to the current setting are dropped. An empty list records that no change is needed. Changes no settings.",
        inputSchema: z.object({
          settings_fingerprint: z.string().length(64).describe("request.settingsFingerprint from this task's context; a changed value means the settings were edited and the context must be reloaded"),
          changes: z.array(z.object({
            field: z.enum(REVIEW_FIELDS),
            value: z.union([z.string().max(4_000), z.number(), z.boolean(), z.null(), z.array(z.union([z.string().max(200), z.object({ city: z.string().max(120), country: z.string().max(8), radiusKm: z.number().optional() })])).max(40)]),
            reason: z.string().max(300),
          })).max(REVIEW_FIELDS.length),
        }).safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => submitSearchReviewProposal(task, input.changes, input.settings_fingerprint, tx))));
      server.registerTool("get_task_time", { description: "Get current UTC time immediately before a direct source verification, without reloading task context.", inputSchema: taskIdentitySchema }, async (input) => result(await withTask(input, principal, async (task) => ({ serverNowUtc: new Date().toISOString(), attemptStartedAt: task.startedAt?.toISOString() ?? null }))));
      server.registerTool("verify_public_source", {
        description: "Have Job Seeker independently fetch the exact public employer/ATS URL before save_job. Returns a current server receipt only for public DNS, HTTP 200 static HTML that matches the submitted employer/title, has vacancy-shaped sections and an apply signal, and has no explicit closed/expired/soft-404 signal. This is a fail-closed static HTML check, not proof that an application submission will succeed.",
        inputSchema: z.object({
          url: z.url().max(4000),
          expected_title: z.string().min(1).max(500),
          expected_company: z.string().min(1).max(300),
        }).safeExtend(taskIdentitySchema.shape),
      }, async (input) => {
        const task = await authorizeTaskClaim(input, principal);
        requireTaskKind(task, ["search"]);
        if (!taskSavesPublicVacancies(task)) throw new WorkerHttpError("Public search is not enabled for this task", 403);
        let receipt;
        try {
          receipt = await verifyPublicSource({ taskId: task.id, attempt: task.attemptCount, url: input.url, expectedTitle: input.expected_title, expectedCompany: input.expected_company });
        } catch (error) {
          if (error instanceof PublicSourceFetchError) throw new WorkerHttpError(error.message, 400);
          throw error;
        }
        return result(await withTask(input, principal, (current, tx) => storePublicSourceReceipt(current, receipt, tx)));
      });
      server.registerTool("lookup_linkedin_jobs", { description: "Check known LinkedIn IDs before fetching details. Returns only source history and fetch eligibility.", inputSchema: taskIdentitySchema.extend({ job_ids: z.array(z.string().regex(/^\d{6,40}$/)).min(1).max(300) }) }, async (input) => result(await withTask(input, principal, (task, tx) => {
        requireTaskKind(task, ["search"]);
        if (!Array.isArray(task.payload.sources) || !task.payload.sources.includes("linkedin")) throw new WorkerHttpError("LinkedIn is not enabled for this task", 403);
        return lookupLinkedinJobs(input.job_ids, tx);
      })));
      server.registerTool("ingest_linkedin_batch", { description: "Persist observations and queue evaluation tasks. Keep companyless evidence discovered_compact; snapshot_ready requires a nonblank, storage-compatible company. Use schemaVersion 1 and stable runKey task:<task_id>:<batch_key>. Same content can be retried safely.", inputSchema: taskIdentitySchema.extend({ batch: linkedinIngestBatchSchema }) }, async (input) => result(await withTask(input, principal, (task, tx) => {
        requireTaskKind(task, ["search"]);
        if (!Array.isArray(task.payload.sources) || !task.payload.sources.includes("linkedin")) throw new WorkerHttpError("LinkedIn is not enabled for this task", 403);
        return ingestLinkedinBatch(input.batch, tx, task);
      })));
      server.registerTool("get_linkedin_scan_state", { description: "Freeze or resume a LinkedIn scan. Backfill is the first pass (14 days unless the installation sets another length, 1 to 30); fresh looks for new roles since the last finished read and needs a compatible first pass to exist. While that first pass is unsettled and still has work a reading could do (actionable), fresh is an early look for new roles and the task stays in the first pass; a first pass with nothing actionable left is over, and fresh is the daily read. A source-capped first pass remains explicitly incomplete even when it is settled. Interrupted phases preserve their original time window and page frontier. Plan URLs omit f_TPR; apply each returned lane's time filter exactly.", inputSchema: linkedinScanPlanSchema.safeExtend(taskIdentitySchema.shape) }, async (input) => result(await withTask(input, principal, (task, tx) => getOrCreateLinkedinScanState(task, input, tx))));
      server.registerTool("record_linkedin_scan_page", { description: "Advance one lane in the named track only after every listed job ID has a durable LinkedIn observation. Requires a complete page, an explicit next cursor or exhaustion, and rejects repeated page IDs.", inputSchema: linkedinScanPageSchema.safeExtend(taskIdentitySchema.shape) }, async (input) => result(await withTask(input, principal, (task, tx) => recordLinkedinScanPage(task, input, tx))));
      server.registerTool("record_linkedin_scan_details", { description: "Acknowledge pending detail IDs from the named track after durable full snapshots exist. The server clears each ID across every compatible fresh/backfill run so older task backlogs are not lost.", inputSchema: linkedinScanDetailsSchema.safeExtend(taskIdentitySchema.shape) }, async (input) => result(await withTask(input, principal, (task, tx) => recordLinkedinScanDetails(task, input, tx))));
      server.registerTool("record_linkedin_scan_stop", { description: "Record a bounded source, authentication, pagination, unavailable-detail, or resource stop without advancing its durable page frontier. For authentication_required and source_backoff, call it the moment the trouble is seen, before the browser closes, and name it in trouble (challenge, different_account or signed_out; refused, slow or errors): the reading is marked at once and a refusal starts its rest at once, whatever is reported afterwards. Include detail_job_id when full evidence is unavailable so it remains an explicit gap without being fetched again. When an incomplete page was durably ingested, include its pending detail IDs so they remain in the compatible backlog.", inputSchema: linkedinScanStopSchema.safeExtend(taskIdentitySchema.shape) }, async (input) => result(await withTask(input, principal, (task, tx) => recordLinkedinScanStop(task, input, tx))));
      // The sign-in link is a credential: it is accepted here, stored only on the
      // connection row while the session runs, and never echoed back or logged.
      server.registerTool("open_linkedin_signin", { description: "For a linkedin_signin task only: hand over the hosted browser's live sign-in link once LinkedIn's sign-in page is open. The owner sees it only on the signed-in Settings card. Returns when the window closes.", inputSchema: taskIdentitySchema.extend({ live_url: z.string().min(1).max(4_000) }) }, async (input) => result(await withoutSigninSecrets(() => withTask(input, principal, (task, tx) => openLinkedinSignin(task, input, tx)))));
      server.registerTool("finish_linkedin_signin", { description: "For a linkedin_signin task only, when the session has ended: connected with the one account name LinkedIn showed and the connection the sign-in was made on (the two-letter country of the home-type connection the provider confirmed for the sign-in browser, or the word local for a local browser on the user's home connection; a connected sign-in without it is refused), expired when the window closed without a sign-in, or failed. Always say what was confirmed about the profile's browsers: browser_closed true only when this session's own browser is confirmed gone or none was started, and swept true only when this worker completed its sweep of browsers an earlier session may have left. Without a confirmation the app keeps the profile held until the browser's time has run out.", inputSchema: taskIdentitySchema.extend(linkedinSigninFinishSchema.shape) }, async (input) => result(await withoutSigninSecrets(() => withTask(input, principal, (task, tx) => finishLinkedinSignin(task, input, tx)))));
      server.registerTool("save_job", { description: "Save an eligible public-web job with both a current worker attestation and the matching server receipt from verify_public_source. Missing, stale, non-200, identity-mismatched, soft-closed or expired evidence is refused. LinkedIn requires separate evaluation.", inputSchema: taskIdentitySchema.extend({ job: publicDiscoveredJobSchema }) }, async (input) => result(await withTask(input, principal, (task, tx) => saveDiscoveredJob(task, input.job, tx))));
      server.registerTool("record_watchlist_site", {
        description: "Report one Watchlist site from watchlist.sites_to_read after opening its page directly: outcome checked with every open role the page shows (title, place, and link when shown) and a one-sentence note, or outcome failed with a reason of a few words when the page cannot be read. Call once per site. The reply lists the roles that are new to the site, to screen with the others.",
        inputSchema: watchlistSiteCheckSchema.safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => recordAssistantSiteCheck(task, input, tx))));
      server.registerTool("record_watchlist_decisions", {
        description: "Record what this search decided about Watchlist roles (role_id from watchlist.roles_to_screen or new_roles): saved with the job_id save_job returned, or not_fit with a short reason. Up to 200 per call. A role that is already decided keeps its first decision.",
        inputSchema: watchlistDecisionsSchema.safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => recordWatchlistDecisions(task, input, tx))));
      server.registerTool("record_web_search", {
        description: "Record one of web_search.searches after running it: search_id, the exact query, and outcome results with what you decided for its first distinct vacancies (at most 5), no_results when it returned none that is new to this run, or blocked when it failed or was refused. saved and already_known name the job_id save_job returned for that same vacancy; skipped names the first rule that failed. Call once per search, before the next one. One live search counts for one search_id: confirmed is false until the worker has seen it run with these words. A confirmed record is not replaced. The reply gives next_search, or stop when the web part is over. Only for a search whose context has a web_search section.",
        inputSchema: webSearchRecordSchema.safeExtend(taskIdentitySchema.shape),
      }, async (input) => result(await withTask(input, principal, (task, tx) => recordWebSearch(task, input, tx))));
      server.registerTool("save_cv_tailoring", { description: "Save this CV tailoring attempt's proposal before completing the task. Each change quotes current wording copied exactly from the supplied CV, found once and not overlapping another change; a change that does not match is refused. Send no changes with a reason when nothing is worth changing. Resending the same content is safe.", inputSchema: cvTailoringSaveSchema.safeExtend(taskIdentitySchema.shape) }, async (input) => {
        const saved = await withTask(input, principal, (task, tx) => saveCvTailoring(task, input, tx));
        // The app, not the worker, tells the owner about the proposal.
        scheduleNotificationDispatch();
        return result(saved);
      });
      server.registerTool("complete_linkedin_evaluation", { description: "Atomically record one policy-fenced structured evaluation and, when promoted, its evidence-bound Job Seeker job.", inputSchema: taskIdentitySchema.extend({ status: z.enum(["promoted", "rejected", "needs_review"]), reason: z.string().min(1).max(10_000), policy_hash: z.string().length(64), evaluation: linkedinEvaluationSchema, job: discoveredJobSchema.optional() }) }, async (input) => result(await withTask(input, principal, (task, tx) => finishLinkedinEvaluation(task, input, tx))));
    }, { serverInfo: { name: "compass-task", version: "1.0.0" }, ...toolInputLimit });
    return await handler(bounded);
  } catch (error) { return workerError(error); }
}
export { authorized as GET, authorized as POST };
