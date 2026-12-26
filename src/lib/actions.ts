"use server";

import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/session";
import { isOpenAccess } from "@/lib/open-access";
import { CANCELLED_IN_APP } from "@/lib/owner-cancel";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db";
import {
  agentTasks,
  agencies,
  companies,
  cvDocuments,
  cvTailorings,
  cvVariants,
  feedback,
  interviewers,
  interviews,
  jobs,
  jobPostingOpens,
  jobStatusHistory,
  notificationPreferences,
  rejections,
  requests,
  searchReviews,
  searchSettings,
  watchlistItems,
  workspaces,
  type InterviewOutcome,
  type InterviewStage,
  type JobStatus,
  type TailoringChange,
  FEEDBACK_REASONS,
} from "@/db/schema";
import { cancelAgentTask, enqueueAgentTask, enqueueCvTailoringTask, enqueueQuestionTask, enqueueSearchTask, getAgentExecutionSettings, legacyRequestTask, resumeAfterUsageLimit, resumeAgentWorker, retryAgentTask, updateAgentExecutionSettings } from "@/lib/agent-tasks";
import { createInterviewRecord, updateInterviewRecord } from "@/lib/interview-mutations";
import { SearchRefusedError, assertSearchExecutorSources, assignableExecutors, directApiCanRunSearch, selectableExecutors } from "@/lib/executor-options";
import { schedulePostingRecheck } from "@/lib/posting-checks";
import { isPostingMoved } from "@/lib/posting-status";
import { cancelLinkedinSignin, LinkedinSigninUnavailable, startLinkedinSignin } from "@/lib/linkedin-connection";
import { availableJobTransitions, canTransitionJob, isJobDestination, moveMessage, resolveJobDestination, stageLabel } from "@/lib/job-workflow";
import {
  INTERVIEW_OUTCOMES,
  INTERVIEW_STAGES,
  parseZonedDateTime,
} from "@/lib/interview-workflow";
import { driveFileId } from "@/lib/cv-document";
import { CV_TAILORING_PURPOSE, hasRoleCopy } from "@/lib/cv-tailoring";
import { lockRoleTailoring, roleTailoringBlocker } from "@/lib/cv-tailoring-store";
import { settingsFromRow } from "@/lib/data";
import { LIMITS, SCHEDULE_FREQUENCIES, WEEKDAYS, WORK_MODES, cutText, generalSettingsMessage, normalizeLocations, normalizeRemote, uniqueTokens, type SearchSettingsValues } from "@/lib/settings";
import { isValidTimeZone } from "@/lib/time";
import type { StoredPreferences } from "@/lib/notification-actions";
import { ALL_NOTIFICATION_SWITCHES } from "@/lib/notification-messages";
import { applySearchReviewInTransaction, currentGeneralSettings, emitOwnerEvent, lockSearchReviewRow as lockReview, lockSettingsWriters, persistSettings, saveMaxJobsInTransaction, saveScheduleInTransaction, undoSearchReviewInTransaction } from "@/lib/settings-writer";
import { REVIEW_LIMITS, ReviewValidationError, isActiveReviewStatus, parseReviewAnswers, storableOwnerText } from "@/lib/search-review";
import { runReviewAction, type ReviewActionResult } from "@/lib/search-review-action";
import { UUID_PATTERN, getActiveSearchReview, reviewTaskDedupeKey, storedQuestions } from "@/lib/search-review-store";
import { getWorkspace, workspaceCandidateLocked } from "@/lib/workspace";
import { normalizeWorkspaceInput, WORKSPACE_ID } from "@/lib/workspace-values";
import { makeDedupeKey, slugify } from "@/lib/format";
import { readDecisionReceipt, signDecisionReceipt } from "@/lib/decision-receipt";
import { applyPromptOpen, type DecisionReceipt, type DecisionResult } from "@/lib/review";
import { historyClock } from "@/lib/history-clock";
import { companyDisplayName, companyDisplayNameFitsStorage, companySlugCandidates, normalizeCompanyIdentity } from "@/lib/company-identity";

async function requireAgentControlSession() {
  if (!isOpenAccess() && !await verifySessionToken((await cookies()).get(SESSION_COOKIE)?.value)) throw new Error("Sign in to control agent tasks");
}

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

function required(form: FormData, key: string) {
  const value = form.get(key)?.toString().trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function boundedInt(form: FormData, key: string, min: number, max: number) {
  const value = Number(required(form, key));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} must be a whole number between ${min} and ${max}`);
  return value;
}

async function currentSettings(tx: Tx): Promise<SearchSettingsValues> {
  const [row] = await tx.select().from(searchSettings).where(eq(searchSettings.id, WORKSPACE_ID)).limit(1);
  return settingsFromRow(row);
}

function revalidateSettings() {
  for (const path of ["/", "/pipeline", "/settings", "/insights", "/activity", "/interviews", "/operator"]) revalidatePath(path);
}

function tokens(form: FormData, key: string, limit: number) {
  return uniqueTokens(form.getAll(key).map(String), limit);
}

type Verdict = "relevant" | "irrelevant" | "maybe";

const VERDICT_MESSAGES: Record<Verdict, string> = {
  relevant: "Shortlisted this role.",
  maybe: "Saved this role for later.",
  irrelevant: "Passed on this role.",
};

function feedbackReasons(form: FormData) {
  return form.getAll("reasons").map(String).filter((value): value is (typeof FEEDBACK_REASONS)[number] => FEEDBACK_REASONS.includes(value as never));
}

function revalidateJob(jobId: string) {
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath(`/jobs/${jobId}`);
}

/** Ends an unanswered "Did you apply?" question; a later opening of the posting asks again. */
async function closeApplyPrompt(tx: Tx, jobId: string, now: Date) {
  await tx.update(jobPostingOpens).set({ answeredAt: now })
    .where(and(eq(jobPostingOpens.jobId, jobId), or(isNull(jobPostingOpens.answeredAt), lt(jobPostingOpens.answeredAt, jobPostingOpens.openedAt))));
}

type JobState = { status: JobStatus; triagedAt: Date | null; statusChangedAt: Date };

function stateOf(job: JobState) {
  return { status: job.status, triagedAt: job.triagedAt?.toISOString() ?? null, statusChangedAt: job.statusChangedAt.toISOString() };
}

function sameState(job: JobState, expected: ReturnType<typeof stateOf>) {
  const actual = stateOf(job);
  return actual.status === expected.status && actual.triagedAt === expected.triagedAt && actual.statusChangedAt === expected.statusChangedAt;
}

async function lockJob(tx: Tx, jobId: string) {
  const [job] = await tx.select({ status: jobs.status, triagedAt: jobs.triagedAt, statusChangedAt: jobs.statusChangedAt }).from(jobs).where(eq(jobs.id, jobId)).limit(1).for("update");
  if (!job) throw new Error("Job not found");
  return job;
}

/**
 * Shortlist, save for later or pass on a role still to review. Returns a signed receipt so Home
 * can undo it, or null when the role is no longer to review.
 */
export async function addFeedback(form: FormData): Promise<DecisionResult | null> {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const verdict = required(form, "verdict") as Verdict;
  if (!["relevant", "irrelevant", "maybe"].includes(verdict)) throw new Error("Invalid verdict");
  const reasons = feedbackReasons(form);
  const note = form.get("note")?.toString().trim() || null;
  const receipt = await getDb().transaction(async (tx): Promise<DecisionReceipt | null> => {
    const current = await lockJob(tx, jobId);
    // Timed after the lock, so a posting opened while this waited is older than this decision.
    const now = await historyClock(tx, jobId);
    // Only roles still to review: a stale view must not overwrite a move made elsewhere.
    if (current.triagedAt || current.status !== "sourced") return null;
    const nextStatus = verdict === "relevant" ? "to_apply" : verdict === "irrelevant" ? "irrelevant" : current.status;
    const result: JobState = { status: nextStatus, triagedAt: now, statusChangedAt: nextStatus !== current.status ? now : current.statusChangedAt };
    const [row] = await tx.insert(feedback).values({ jobId, verdict, reasons, note, createdAt: now }).returning({ id: feedback.id });
    await tx.update(jobs).set(result).where(eq(jobs.id, jobId));
    const historyIds: string[] = [];
    if (nextStatus !== current.status) {
      const [history] = await tx.insert(jobStatusHistory).values({ jobId, fromStatus: current.status, toStatus: nextStatus, note: `Triage decision: ${verdict}`, fromTriaged: false, actor: "owner", createdAt: now }).returning({ id: jobStatusHistory.id });
      historyIds.push(history.id);
    }
    await emitOwnerEvent(tx, "feedback_added", { job_id: jobId, verdict, reasons, note, resulting_status: nextStatus }, VERDICT_MESSAGES[verdict], jobId);
    return { jobId, feedbackId: row.id, historyIds, prior: stateOf(current), result: stateOf(result) };
  });
  revalidateJob(jobId);
  return receipt ? { token: await signDecisionReceipt(receipt), feedbackId: receipt.feedbackId } : null;
}

/** Adds reasons and a note to a pass made with one tap on Home. */
export async function addPassReasons(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const feedbackId = required(form, "feedbackId");
  const reasons = feedbackReasons(form);
  const note = form.get("note")?.toString().trim() || null;
  await getDb().transaction(async (tx) => {
    // Lock the role first, in the same order as Undo, so the two cannot deadlock.
    await lockJob(tx, jobId);
    const [row] = await tx.update(feedback).set({ reasons, note }).where(and(eq(feedback.id, feedbackId), eq(feedback.jobId, jobId), eq(feedback.verdict, "irrelevant"))).returning({ id: feedback.id });
    if (!row) throw new Error("That pass was not found");
    await emitOwnerEvent(tx, "feedback_updated", { job_id: jobId, verdict: "irrelevant", reasons, note }, "Added reasons for passing on this role.", jobId);
  });
  revalidateJob(jobId);
  revalidatePath("/insights");
  return { reasons };
}

/** Answers "Did you apply?" on Home. Applied moves the role to Applied (through Shortlisted when it was still to review). */
export async function answerApplyPrompt(form: FormData): Promise<DecisionResult | null> {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const answer = required(form, "answer");
  if (answer !== "applied" && answer !== "not_yet") throw new Error("Invalid answer");
  const openedAt = required(form, "openedAt");
  const receipt = await getDb().transaction(async (tx): Promise<DecisionReceipt | null> => {
    const current = await lockJob(tx, jobId);
    // Timed after the lock, so a posting opened while this waited is older than this decision.
    const now = await historyClock(tx, jobId);
    const [prompt] = await tx.select({ openedAt: jobPostingOpens.openedAt, answeredAt: jobPostingOpens.answeredAt }).from(jobPostingOpens).where(eq(jobPostingOpens.jobId, jobId)).limit(1);
    // Each answer names the opening it answers, so an older tab cannot answer a newer opening.
    if (!prompt || prompt.openedAt.toISOString() !== openedAt) throw new Error("This question no longer applies");
    // A question answered, or a role moved or reviewed, in another tab no longer applies.
    const open = applyPromptOpen(current, prompt);
    if (answer === "not_yet") {
      // Writing an answer to a question that already ended would hide it if that ending is undone.
      if (open) await tx.update(jobPostingOpens).set({ answeredAt: now }).where(eq(jobPostingOpens.jobId, jobId));
      return null;
    }
    if (!open) throw new Error("This question no longer applies");
    await tx.update(jobPostingOpens).set({ answeredAt: now }).where(eq(jobPostingOpens.jobId, jobId));
    const settings = await currentSettings(tx);
    const followUpOn = new Date(now.getTime() + settings.followUpDays * 86_400_000).toISOString().slice(0, 10);
    const steps: Array<{ from: JobStatus; to: JobStatus; fromTriaged: boolean; at: Date }> = [];
    if (current.status === "sourced") steps.push({ from: "sourced", to: "to_apply", fromTriaged: Boolean(current.triagedAt), at: now });
    // A millisecond apart, so the move to Applied is always the latest entry.
    steps.push({ from: "to_apply", to: "applied", fromTriaged: current.status === "sourced" ? true : Boolean(current.triagedAt), at: new Date(now.getTime() + 1) });
    const result: JobState = { status: "applied", statusChangedAt: steps[steps.length - 1].at, triagedAt: current.triagedAt ?? now };
    await tx.update(jobs).set(result).where(eq(jobs.id, jobId));
    const historyIds: string[] = [];
    for (const step of steps) {
      const [history] = await tx.insert(jobStatusHistory).values({ jobId, fromStatus: step.from, toStatus: step.to, note: "Answered “Did you apply?”", fromTriaged: step.fromTriaged, actor: "owner", createdAt: step.at }).returning({ id: jobStatusHistory.id });
      historyIds.push(history.id);
      const payload: Record<string, unknown> = { job_id: jobId, from_status: step.from, to_status: step.to, note: "Answered “Did you apply?”" };
      if (step.to === "applied") payload.suggested_follow_up_on = followUpOn;
      await emitOwnerEvent(tx, "status_changed", payload, moveMessage({ status: step.from, triaged: step.fromTriaged }, { status: step.to, triaged: true }), jobId);
    }
    return { jobId, feedbackId: null, historyIds, prior: stateOf(current), result: stateOf(result), promptAnsweredAt: prompt.answeredAt?.toISOString() ?? null };
  });
  revalidateJob(jobId);
  return receipt ? { token: await signDecisionReceipt(receipt), feedbackId: null } : null;
}

/** Undoes a one-tap decision from Home, provided nothing has changed the role since. */
export async function undoDecision(form: FormData) {
  await requireAgentControlSession();
  const receipt = await readDecisionReceipt(form.get("receipt"));
  const { jobId, prior } = receipt;
  const moved = new Error("This role has changed since. Change it from its page.");
  await getDb().transaction(async (tx) => {
    const current = await lockJob(tx, jobId);
    // The role must still be exactly as the decision left it.
    if (!sameState(current, receipt.result)) throw moved;
    const count = receipt.historyIds.length;
    const latest = await tx.select({ id: jobStatusHistory.id, createdAt: jobStatusHistory.createdAt })
      .from(jobStatusHistory).where(eq(jobStatusHistory.jobId, jobId)).orderBy(desc(jobStatusHistory.createdAt)).limit(Math.max(count, 1));
    let decision: typeof feedback.$inferSelect | undefined;
    if (receipt.feedbackId) {
      [decision] = await tx.select().from(feedback).where(eq(feedback.jobId, jobId)).orderBy(desc(feedback.createdAt)).limit(1);
      if (decision?.id !== receipt.feedbackId) throw moved;
    }
    if (count > 0) {
      const expected = [...receipt.historyIds].reverse();
      if (latest.length < count || latest.slice(0, count).some((row, index) => row.id !== expected[index])) throw moved;
    } else if (!decision || (latest[0] && latest[0].createdAt > decision.createdAt)) {
      throw moved;
    }
    await tx.update(jobs).set({ status: prior.status, statusChangedAt: new Date(prior.statusChangedAt), triagedAt: prior.triagedAt ? new Date(prior.triagedAt) : null }).where(eq(jobs.id, jobId));
    if (count > 0) await tx.delete(jobStatusHistory).where(and(eq(jobStatusHistory.jobId, jobId), inArray(jobStatusHistory.id, receipt.historyIds)));
    if (receipt.promptAnsweredAt !== undefined) {
      await tx.update(jobPostingOpens).set({ answeredAt: receipt.promptAnsweredAt ? new Date(receipt.promptAnsweredAt) : null }).where(eq(jobPostingOpens.jobId, jobId));
    }
    if (decision) {
      await tx.delete(feedback).where(eq(feedback.id, decision.id));
      await emitOwnerEvent(tx, "feedback_undone", { job_id: jobId, verdict: decision.verdict, restored_status: prior.status }, "Undid the review decision.", jobId);
    } else {
      await emitOwnerEvent(tx, "status_changed", { job_id: jobId, from_status: current.status, to_status: prior.status, undo: true }, `Undid the move to ${stageLabel(current.status, current.triagedAt)}.`, jobId);
    }
  });
  revalidateJob(jobId);
  revalidatePath("/insights");
}

export async function moveJob(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const destination = required(form, "status");
  const note = form.get("note")?.toString().trim() || null;
  if (!isJobDestination(destination)) throw new Error("Invalid status");
  const { status: toStatus, triaged } = resolveJobDestination(destination);
  await getDb().transaction(async (tx) => {
    const [current] = await tx.select({ status: jobs.status, triagedAt: jobs.triagedAt }).from(jobs).where(eq(jobs.id, jobId)).limit(1).for("update");
    if (!current) throw new Error("Job not found");
    const now = await historyClock(tx, jobId);
    if (current.status === toStatus) {
      if (toStatus !== "sourced" || Boolean(current.triagedAt) === triaged) return;
      await tx.update(jobs).set({ triagedAt: triaged ? now : null }).where(eq(jobs.id, jobId));
      // Moving between review and later leaves the status alone, so end any "Did you apply?" question explicitly.
      await closeApplyPrompt(tx, jobId, now);
      await emitOwnerEvent(tx, "triage_changed", { job_id: jobId, saved_for_later: triaged, note }, triaged ? "Saved this role for later." : "Returned this role to review.", jobId);
      return;
    }
    if (!canTransitionJob(current.status, toStatus)) throw new Error(`Cannot move a job from ${current.status} to ${toStatus}. Available: ${availableJobTransitions(current.status).join(", ") || "none"}`);
    await tx.update(jobs).set({ status: toStatus, statusChangedAt: now, ...(toStatus === "sourced" ? { triagedAt: triaged ? now : null } : {}) }).where(eq(jobs.id, jobId));
    await tx.insert(jobStatusHistory).values({ jobId, fromStatus: current.status, toStatus, note, fromTriaged: Boolean(current.triagedAt), actor: "owner", createdAt: now });
    const payload: Record<string, unknown> = { job_id: jobId, from_status: current.status, to_status: toStatus, note };
    if (toStatus === "sourced") payload.saved_for_later = triaged;
    if (toStatus === "applied") {
      const settings = await currentSettings(tx);
      payload.suggested_follow_up_on = new Date(Date.now() + settings.followUpDays * 86_400_000).toISOString().slice(0, 10);
    }
    await emitOwnerEvent(tx, "status_changed", payload, moveMessage({ status: current.status, triaged: current.triagedAt }, { status: toStatus, triaged }), jobId);
  });
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath(`/jobs/${jobId}`);
}

export async function undoLastJobMove(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  await getDb().transaction(async (tx) => {
    const [current] = await tx.select({ status: jobs.status, triagedAt: jobs.triagedAt, postingMovedReason: jobs.postingMovedReason }).from(jobs).where(eq(jobs.id, jobId)).limit(1).for("update");
    const [latest] = await tx.select().from(jobStatusHistory).where(eq(jobStatusHistory.jobId, jobId)).orderBy(desc(jobStatusHistory.createdAt)).limit(1);
    if (!current || !latest?.fromStatus || latest.toStatus !== current.status) throw new Error("There is no current move to undo");
    // Undoing Bring back would archive the role without its Closed reason, hiding it everywhere.
    if (latest.fromStatus === "archived") throw new Error("This move cannot be undone; move the role instead");
    const now = await historyClock(tx, jobId);
    // Put the job back in the bucket it came from: rows written before the flag existed leave the triage state alone.
    const triage = latest.fromTriaged == null ? {} : { triagedAt: latest.fromTriaged ? current.triagedAt ?? now : null };
    // Undoing a posting check's move is a Bring back: the check never moves the role again.
    const posting = current.postingMovedReason ? { postingMovedAt: null, postingMovedReason: null, postingBroughtBackAt: now } : {};
    await tx.update(jobs).set({ status: latest.fromStatus, statusChangedAt: now, ...triage, ...posting }).where(eq(jobs.id, jobId));
    await tx.insert(jobStatusHistory).values({ jobId, fromStatus: current.status, toStatus: latest.fromStatus, note: "Undid the previous status move", fromTriaged: Boolean(current.triagedAt), actor: "owner", createdAt: now });
    await emitOwnerEvent(tx, "status_changed", { job_id: jobId, from_status: current.status, to_status: latest.fromStatus, undo: true }, `Undid the move to ${stageLabel(current.status, current.triagedAt)}.`, jobId);
  });
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath(`/jobs/${jobId}`);
}

/** Returns a role a posting check moved to Closed to where it was; checks never move it again. */
export async function bringBackJob(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  await getDb().transaction(async (tx) => {
    const [current] = await tx.select({ status: jobs.status, statusChangedAt: jobs.statusChangedAt, triagedAt: jobs.triagedAt, postingMovedAt: jobs.postingMovedAt, postingMovedReason: jobs.postingMovedReason }).from(jobs).where(eq(jobs.id, jobId)).for("no key update").limit(1);
    if (!current) throw new Error("Job not found");
    if (!isPostingMoved(current)) throw new Error("This role was not moved by a posting check");
    const [move] = await tx.select().from(jobStatusHistory).where(and(eq(jobStatusHistory.jobId, jobId), eq(jobStatusHistory.toStatus, "archived"), eq(jobStatusHistory.actor, "system"))).orderBy(desc(jobStatusHistory.createdAt)).limit(1);
    const restored = move?.fromStatus === "to_apply" ? "to_apply" as const : "sourced" as const;
    const now = await historyClock(tx, jobId);
    // As with undo: put it back in the bucket it came from (to review, or saved for later).
    const triage = move?.fromTriaged == null ? {} : { triagedAt: move.fromTriaged ? current.triagedAt ?? now : null };
    await tx.update(jobs).set({ status: restored, statusChangedAt: now, postingMovedAt: null, postingMovedReason: null, postingBroughtBackAt: now, ...triage }).where(eq(jobs.id, jobId));
    await tx.insert(jobStatusHistory).values({ jobId, fromStatus: "archived", toStatus: restored, note: "Brought back", fromTriaged: Boolean(current.triagedAt), actor: "owner", createdAt: now });
    await emitOwnerEvent(tx, "job_brought_back", { job_id: jobId, to_status: restored, moved_reason: current.postingMovedReason }, "Brought this role back from Closed.", jobId);
  });
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath(`/jobs/${jobId}`);
}

export async function addInterview(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const stage = required(form, "stage") as InterviewStage;
  if (!INTERVIEW_STAGES.includes(stage)) throw new Error("Invalid interview stage");
  const timeZone = required(form, "timeZone");
  const scheduledAt = parseZonedDateTime(required(form, "scheduledLocal"), timeZone);
  const locationOrLink = form.get("locationOrLink")?.toString().trim() || null;
  const notesMd = form.get("notesMd")?.toString().trim() || null;
  const { interview } = await createInterviewRecord({
    jobId,
    stage,
    scheduledAt,
    timeZone,
    locationOrLink,
    notesMd,
  }, "owner");
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath("/interviews");
  revalidatePath(`/jobs/${jobId}`);
  redirect(`/interviews/${interview.id}`);
}

export async function updateInterview(form: FormData) {
  await requireAgentControlSession();
  const interviewId = required(form, "interviewId");
  const stage = required(form, "stage") as InterviewStage;
  if (!INTERVIEW_STAGES.includes(stage)) throw new Error("Invalid interview stage");
  const outcome = required(form, "outcome") as InterviewOutcome;
  if (!INTERVIEW_OUTCOMES.includes(outcome)) throw new Error("Invalid interview outcome");
  const timeZone = required(form, "timeZone");
  const scheduledAt = parseZonedDateTime(required(form, "scheduledLocal"), timeZone);
  const { interview } = await updateInterviewRecord({
    interviewId,
    stage,
    scheduledAt,
    timeZone,
    locationOrLink: form.get("locationOrLink")?.toString().trim() || null,
    notesMd: form.get("notesMd")?.toString().trim() || null,
    outcome,
  }, "owner");
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath("/interviews");
  revalidatePath(`/interviews/${interviewId}`);
  revalidatePath(`/jobs/${interview.jobId}`);
}

export async function addInterviewer(form: FormData) {
  await requireAgentControlSession();
  const interviewId = required(form, "interviewId");
  const name = required(form, "name");
  const roleTitle = form.get("roleTitle")?.toString().trim() || null;
  const linkedinUrl = form.get("linkedinUrl")?.toString().trim() || null;
  await getDb().transaction(async (tx) => {
    const [person] = await tx.insert(interviewers).values({ interviewId, name, roleTitle, linkedinUrl }).onConflictDoNothing({ target: [interviewers.interviewId, interviewers.name] }).returning({ id: interviewers.id });
    if (!person) return;
    await emitOwnerEvent(tx, "interviewer_added", { interviewer_id: person.id, interview_id: interviewId, name, role_title: roleTitle, linkedin_url: linkedinUrl }, `Added interviewer ${name}.`);
  });
  revalidatePath(`/interviews/${interviewId}`);
}

export async function decideTailoringChange(form: FormData) {
  await requireAgentControlSession();
  const tailoringId = required(form, "tailoringId");
  const changeId = required(form, "changeId");
  const decision = required(form, "decision") as "accepted" | "rejected";
  if (!["accepted", "rejected"].includes(decision)) throw new Error("Invalid decision");
  let jobId: string | null = null;
  await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(cvTailorings).where(eq(cvTailorings.id, tailoringId)).for("update").limit(1);
    if (!row) throw new Error("Tailoring not found");
    if (row.status === "dismissed") throw new Error("These changes were dismissed; refresh before deciding them");
    const currentChange = (row.changes as TailoringChange[]).find((change) => change.id === changeId);
    if (!currentChange) throw new Error("Tailoring change not found");
    if (currentChange.decision === decision) return;
    if (currentChange.decision !== "pending") throw new Error("This change was already decided; refresh before changing it");
    const changes = (row.changes as TailoringChange[]).map((change) => change.id === changeId ? { ...change, decision } : change);
    const complete = changes.every((change) => change.decision !== "pending");
    await tx.update(cvTailorings).set({ changes, ...(complete ? { status: "reviewed" as const, decidedAt: new Date() } : {}) }).where(eq(cvTailorings.id, tailoringId));
    await emitOwnerEvent(tx, "tailoring_decided", { tailoring_id: tailoringId, job_id: row.jobId, change_id: changeId, decision, complete, changes }, `${decision === "accepted" ? "Accepted" : "Rejected"} a CV tailoring change.`, row.jobId);
    jobId = row.jobId;
  });
  revalidatePath("/");
  revalidatePath("/cv");
  if (jobId) revalidatePath(`/jobs/${jobId}`);
}

export async function dismissTailoring(form: FormData) {
  await requireAgentControlSession();
  const tailoringId = required(form, "tailoringId");
  // The CV review asks to go back to CV; Home stays put. No caller-supplied URL is followed.
  const backToCv = form.get("returnTo") === "/cv";
  let roleJobId: string | null = null;
  await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(cvTailorings).where(eq(cvTailorings.id, tailoringId)).for("update").limit(1);
    if (!row) throw new Error("Tailoring not found");
    // A dismissed role copy leaves nothing to show, so its review returns to the role.
    if (row.baseContentMd !== null) roleJobId = row.jobId;
    if (row.status !== "proposed") return;
    const pending = (row.changes as TailoringChange[]).filter((change) => change.decision === "pending").length;
    await tx.update(cvTailorings).set({ status: "dismissed", decidedAt: new Date() }).where(eq(cvTailorings.id, tailoringId));
    await emitOwnerEvent(tx, "tailoring_dismissed", { tailoring_id: tailoringId, job_id: row.jobId, pending_changes: pending }, "Dismissed the proposed CV changes without deciding them.", row.jobId);
  });
  revalidatePath("/");
  revalidatePath("/cv");
  revalidatePath("/activity");
  if (roleJobId) revalidatePath(`/jobs/${roleJobId}`);
  if (backToCv) redirect(roleJobId ? `/jobs/${roleJobId}` : "/cv");
}

export async function updateCvContent(form: FormData) {
  await requireAgentControlSession();
  const variantId = required(form, "variantId");
  const slug = required(form, "slug");
  const oldText = required(form, "oldText");
  const newText = required(form, "newText");
  const expectedVersion = Number(required(form, "version"));
  const occurrence = Number(required(form, "occurrence"));
  await getDb().transaction(async (tx) => {
    const [variant] = await tx.select().from(cvVariants).where(and(eq(cvVariants.id, variantId), eq(cvVariants.slug, slug))).limit(1);
    if (!variant) throw new Error("CV variant not found");
    if (variant.version !== expectedVersion) throw new Error("The CV changed; refresh before editing");
    let start = -1;
    let from = 0;
    for (let index = 0; index <= occurrence; index += 1) {
      start = variant.contentMd.indexOf(oldText, from);
      if (start < 0) throw new Error("The selected paragraph changed; refresh before editing");
      from = start + oldText.length;
    }
    const contentMd = variant.contentMd.slice(0, start) + newText + variant.contentMd.slice(start + oldText.length);
    await tx.update(cvVariants).set({ contentMd, version: variant.version + 1, updatedAt: new Date() }).where(eq(cvVariants.id, variantId));
    await emitOwnerEvent(tx, "cv_updated", { variant_slug: slug, section: "inline", old_text: oldText, new_text: newText, version: variant.version + 1 }, `Edited ${slug} directly.`);
  });
  revalidatePath("/cv");
}

export async function markCvReady(form: FormData) {
  await requireAgentControlSession();
  const tailoringId = form.get("tailoringId")?.toString();
  if (tailoringId) {
    await getDb().transaction(async (tx) => {
      const [row] = await tx.select({ tailoring: cvTailorings, company: companies.name }).from(cvTailorings).innerJoin(jobs, eq(cvTailorings.jobId, jobs.id)).innerJoin(companies, eq(jobs.companyId, companies.id)).where(eq(cvTailorings.id, tailoringId)).limit(1);
      if (!row || !hasRoleCopy(row.tailoring)) throw new Error("This role has no CV of its own");
      await emitOwnerEvent(tx, "cv_ready", { tailoring_id: tailoringId, job_id: row.tailoring.jobId, source_variant_id: row.tailoring.cvVariantId, role_copy: true }, `Marked the CV for ${row.company} ready to send.`, row.tailoring.jobId);
    });
    revalidatePath("/cv");
    return;
  }
  const variantId = required(form, "variantId");
  const slug = required(form, "slug");
  await getDb().transaction(async (tx) => {
    const [variant] = await tx.select().from(cvVariants).where(eq(cvVariants.id, variantId)).limit(1);
    if (!variant) throw new Error("CV variant not found");
    await emitOwnerEvent(tx, "cv_ready", { variant_id: variantId, variant_slug: slug, version: variant.version }, `Marked ${slug} v${variant.version} ready to send.`);
  });
  revalidatePath("/cv");
}

export async function createRequest(form: FormData) {
  await requireAgentControlSession();
  const text = cutText(required(form, "text"), 10_000);
  const jobId = form.get("jobId")?.toString() || null;
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`question:${jobId}:${text}`}))`);
    const [existing] = await tx.select({ id: requests.id }).from(requests).where(and(eq(requests.text, text), jobId ? eq(requests.jobId, jobId) : isNull(requests.jobId), inArray(requests.status, ["open", "in_progress"]))).limit(1);
    if (existing) return;
    const execution = await getAgentExecutionSettings(tx);
    const workspace = await getWorkspace(tx);
    await enqueueQuestionTask({ text, jobId, executor: execution.searchExecutor, payload: { candidateId: workspace.candidateId, budgets: { maxDurationSeconds: execution.maxDurationSeconds } } }, tx);
  });
  revalidatePath("/"); revalidatePath("/activity");
  if (jobId) revalidatePath(`/jobs/${jobId}`);
}

/** Tailor my CV: queues a background run that ends in a proposal to review on a copy of the CV. */
export async function requestCvTailoring(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  await getDb().transaction(async (tx) => {
    await lockRoleTailoring(tx, jobId);
    const [row] = await tx.select({ job: jobs, company: companies.name }).from(jobs).innerJoin(companies, eq(jobs.companyId, companies.id)).where(eq(jobs.id, jobId)).limit(1);
    if (!row) throw new Error("Role not found");
    // One round per role: a run, an open proposal or a kept role CV already answers the button.
    if (await roleTailoringBlocker(tx, row.job.id)) return;
    const cvVariantId = await tailoringSourceCv(tx, row.job.recommendedCvVariantId);
    const [execution, workspace] = await Promise.all([getAgentExecutionSettings(tx), getWorkspace(tx)]);
    await enqueueCvTailoringTask({ text: `Tailor my CV for ${row.job.title} at ${row.company}`, jobId, cvVariantId, executor: execution.searchExecutor, payload: { candidateId: workspace.candidateId, budgets: { maxDurationSeconds: execution.maxDurationSeconds } } }, tx);
  });
  revalidatePath("/"); revalidatePath("/activity"); revalidatePath(`/jobs/${jobId}`);
}

/** The role's Best CV, or the first CV when the role names none. */
async function tailoringSourceCv(tx: Tx, recommended: string | null) {
  if (recommended) {
    const [best] = await tx.select({ id: cvVariants.id }).from(cvVariants).where(eq(cvVariants.id, recommended)).limit(1);
    if (best) return best.id;
  }
  const [first] = await tx.select({ id: cvVariants.id }).from(cvVariants).orderBy(asc(cvVariants.name)).limit(1);
  if (!first) throw new Error("Add a CV before tailoring it");
  return first.id;
}

export async function completeFollowUp(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  await getDb().transaction(async (tx) => {
    const [job] = await tx.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId)).limit(1);
    if (!job) throw new Error("Job not found");
    await emitOwnerEvent(tx, "followup_completed", { job_id: jobId, status: job.status }, "Marked the application follow-up complete.", jobId);
  });
  revalidatePath("/");
  revalidatePath(`/jobs/${jobId}`);
}

export async function retryRequest(form: FormData) {
  await requireAgentControlSession();
  const requestId = required(form, "requestId");
  let jobId: string | null = null;
  await getDb().transaction(async (tx) => {
    // Lock order matches the worker's save and task retries: task row, then role lock, then request row.
    const [peek] = await tx.select({ purpose: requests.purpose, jobId: requests.jobId }).from(requests).where(eq(requests.id, requestId)).limit(1);
    const [task] = await tx.select().from(agentTasks).where(eq(agentTasks.requestId, requestId)).orderBy(desc(agentTasks.createdAt)).limit(1).for("update");
    if (peek?.purpose === CV_TAILORING_PURPOSE && peek.jobId) await lockRoleTailoring(tx, peek.jobId);
    const [request] = await tx.select().from(requests).where(eq(requests.id, requestId)).for("update").limit(1);
    if (!request || request.status !== "failed") return;
    if (request.purpose === CV_TAILORING_PURPOSE && request.jobId) {
      // One round per role: a role that already has a proposal, its own CV or another run needs no retry.
      if (await roleTailoringBlocker(tx, request.jobId, { requestId })) {
        await tx.update(requests).set({ status: "dismissed", updatedAt: new Date() }).where(eq(requests.id, requestId));
        await emitOwnerEvent(tx, "request_dismissed", { request_id: requestId, job_id: request.jobId, purpose: request.purpose, reason: "role_has_cv" }, "Cleared a failed CV tailoring request; the role already has CV changes or another run.", request.jobId);
        jobId = request.jobId;
        return;
      }
    }
    if (request.purpose === CV_TAILORING_PURPOSE && task?.kind !== "cv_tailor") {
      // A request from the old button ran as a question; start a tailoring run for it instead.
      if (!request.jobId) throw new Error("This request has no role");
      const [job] = await tx.select({ recommendedCvVariantId: jobs.recommendedCvVariantId }).from(jobs).where(eq(jobs.id, request.jobId)).limit(1);
      if (!job) throw new Error("Role not found");
      const cvVariantId = await tailoringSourceCv(tx, job.recommendedCvVariantId);
      const [execution, workspace] = await Promise.all([getAgentExecutionSettings(tx), getWorkspace(tx)]);
      const payload = { ...request.payload, candidateId: workspace.candidateId, jobId: request.jobId, cvVariantId, budgets: { maxDurationSeconds: execution.maxDurationSeconds } };
      await enqueueAgentTask({ requestId, kind: "cv_tailor", executor: execution.searchExecutor, dedupeKey: `cv-tailor:${requestId}`, payload }, tx);
      await tx.update(requests).set({ status: "open", errorMd: null, payload, updatedAt: new Date() }).where(eq(requests.id, requestId));
      jobId = request.jobId;
      return;
    }
    jobId = request.jobId;
    if (task) await retryAgentTask(task.id, undefined, tx);
    else {
      const execution = await getAgentExecutionSettings(tx);
      const workspace = await getWorkspace(tx);
      const legacy = legacyRequestTask(request, execution, workspace.candidateId);
      if ("refusal" in legacy) {
        // Nothing is queued; the request stays failed and says what to change.
        await tx.update(requests).set({ errorMd: legacy.refusal, updatedAt: new Date() }).where(eq(requests.id, requestId));
        return;
      }
      await enqueueAgentTask(legacy.input, tx);
      await tx.update(requests).set({ status: "open", errorMd: null, updatedAt: new Date() }).where(eq(requests.id, requestId));
    }
  });
  revalidatePath("/"); revalidatePath("/activity");
  if (jobId) revalidatePath(`/jobs/${jobId}`);
}

export async function dismissRequest(form: FormData) {
  await requireAgentControlSession();
  const requestId = required(form, "requestId");
  let jobId: string | null = null;
  await getDb().transaction(async (tx) => {
    const [request] = await tx.select().from(requests).where(eq(requests.id, requestId)).for("update").limit(1);
    if (!request || request.status !== "failed") return;
    const [active] = await tx.select({ id: agentTasks.id }).from(agentTasks).where(and(eq(agentTasks.requestId, requestId), inArray(agentTasks.status, ["queued", "running", "waiting_for_user"]))).limit(1);
    if (active) throw new Error("This request is being retried; refresh before dismissing it");
    jobId = request.jobId;
    await tx.update(requests).set({ status: "dismissed", updatedAt: new Date() }).where(eq(requests.id, requestId));
    await emitOwnerEvent(tx, "request_dismissed", { request_id: requestId, job_id: request.jobId, purpose: request.purpose }, `Dismissed a failed request: ${request.text.slice(0, 120)}`, request.jobId ?? undefined);
  });
  revalidatePath("/"); revalidatePath("/activity");
  if (jobId) revalidatePath(`/jobs/${jobId}`);
}

export async function addNote(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const note = required(form, "note");
  await getDb().transaction(async (tx) => {
    await emitOwnerEvent(tx, "note_added", { job_id: jobId, note }, "Added a note.", jobId);
  });
  revalidatePath(`/jobs/${jobId}`);
}

export async function saveInterviewPrep(form: FormData) {
  await requireAgentControlSession();
  const interviewId = required(form, "interviewId");
  const checklist = form.getAll("checklist").map(String);
  const questionsMd = form.get("questionsMd")?.toString().trim() || null;
  const postInterviewNotesMd = form.get("postInterviewNotesMd")?.toString().trim() || null;
  await getDb().transaction(async (tx) => {
    // Lock the role before the interview, in the same order as rescheduling, so the two cannot deadlock.
    const [owner] = await tx.select({ jobId: interviews.jobId }).from(interviews).where(eq(interviews.id, interviewId)).limit(1);
    if (!owner) throw new Error("Interview not found");
    await lockJob(tx, owner.jobId);
    const [current] = await tx.select({ jobId: interviews.jobId, checklist: interviews.checklist }).from(interviews).where(eq(interviews.id, interviewId)).limit(1).for("update");
    if (!current) throw new Error("Interview not found");
    const baseChecklist = current.checklist.length ? current.checklist : [
      { id: "research", label: "Review the company and interviewer brief", done: false },
      { id: "stories", label: "Choose two STAR examples", done: false },
      { id: "questions", label: "Prepare questions to ask", done: false },
      { id: "tech", label: "Test the meeting link, camera, and audio", done: false },
      { id: "followup", label: "Plan the post-interview thank-you note", done: false },
    ];
    const items = baseChecklist.map((item) => ({ ...item, done: checklist.includes(item.id) }));
    await tx.update(interviews).set({ checklist: items, questionsMd, postInterviewNotesMd }).where(eq(interviews.id, interviewId));
    await emitOwnerEvent(tx, "interview_prep_updated", { interview_id: interviewId, checklist: items, questions_md: questionsMd, post_interview_notes_md: postInterviewNotesMd }, "Updated interview preparation.", current.jobId);
  });
  revalidatePath(`/interviews/${interviewId}`);
}

export async function recordRejection(form: FormData) {
  await requireAgentControlSession();
  const jobId = required(form, "jobId");
  const occurredAt = new Date(required(form, "occurredAt"));
  if (Number.isNaN(occurredAt.getTime())) throw new Error("Invalid rejection date");
  const stage = form.get("stage")?.toString().trim() || null;
  const reasonCategory = form.get("reasonCategory")?.toString().trim() || null;
  const reasonDetail = form.get("reasonDetail")?.toString().trim() || null;
  const learningMd = form.get("learningMd")?.toString().trim() || null;
  const responseNeeded = form.get("responseNeeded") === "on";
  await getDb().transaction(async (tx) => {
    const [current] = await tx.select({ status: jobs.status, triagedAt: jobs.triagedAt }).from(jobs).where(eq(jobs.id, jobId)).limit(1).for("update");
    if (!current) throw new Error("Job not found");
    // Timed with the role's row locked: a history entry dated by the transaction's start could sort before a move that finished first.
    const now = await historyClock(tx, jobId);
    await tx.insert(rejections).values({ jobId, occurredAt, stage, reasonCategory, reasonDetail, learningMd, responseNeeded }).onConflictDoUpdate({
      target: rejections.jobId,
      set: { occurredAt, stage, reasonCategory, reasonDetail, learningMd, responseNeeded, updatedAt: now },
    });
    if (current.status !== "rejected") {
      await tx.update(jobs).set({ status: "rejected", statusChangedAt: occurredAt }).where(eq(jobs.id, jobId));
      await tx.insert(jobStatusHistory).values({ jobId, fromStatus: current.status, toStatus: "rejected", note: reasonDetail || "Rejection recorded", fromTriaged: Boolean(current.triagedAt), actor: "owner", createdAt: now });
    }
    await emitOwnerEvent(tx, "rejection_recorded", { job_id: jobId, occurred_at: occurredAt.toISOString(), stage, reason_category: reasonCategory, reason_detail: reasonDetail, learning_md: learningMd, response_needed: responseNeeded }, "Recorded a rejection and its learning.", jobId);
  });
  revalidatePath("/");
  revalidatePath("/pipeline");
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/insights");
}

/** Returns what it stored, so the form that sent it knows its save went through and when, without waiting for the page to be read again. */
export async function updateNotificationPreferences(form: FormData): Promise<StoredPreferences> {
  await requireAgentControlSession();
  const minimumFitScore = boundedInt(form, "minimumFitScore", 0, 100);
  const interviewReminderHours = boundedInt(form, "interviewReminderHours", 1, 168);
  const on = (key: string) => form.get(key) === "on";
  const values = {
    highFitJobs: on("highFitJobs"),
    dailySummary: on("dailySummary"),
    weeklyDigest: on("weeklyDigest"),
    interviewReminders: on("interviewReminders"),
    followUpsDue: on("followUpsDue"),
    tailoringReady: on("tailoringReady"),
    requestAnswered: on("requestAnswered"),
    watchlistFindings: on("watchlistFindings"),
    automationFailures: on("automationFailures"),
    minimumFitScore,
    interviewReminderHours,
    updatedAt: new Date(),
  };
  await getDb().transaction(async (tx) => {
    await tx.insert(notificationPreferences).values({ id: WORKSPACE_ID, ...values }).onConflictDoUpdate({ target: notificationPreferences.id, set: values });
    await emitOwnerEvent(tx, "notification_preferences_updated", { ...values, updatedAt: undefined }, "Updated notification preferences.");
  });
  revalidatePath("/settings");
  return { savedAt: values.updatedAt.toISOString(), switches: ALL_NOTIFICATION_SWITCHES.map((key) => (values[key] ? "1" : "0")).join(""), minimumFitScore, interviewReminderHours };
}

export async function saveGeneralSettings(form: FormData) {
  await requireAgentControlSession();
  const timeZone = required(form, "timeZone");
  if (!isValidTimeZone(timeZone)) throw new Error("Choose a valid time zone");
  const followUpDays = boundedInt(form, "followUpDays", 1, 90);
  const applicationsTarget = boundedInt(form, "applicationsTarget", 0, 50);
  const conversationsTarget = boundedInt(form, "conversationsTarget", 0, 50);
  await getDb().transaction(async (tx) => {
    const before = await currentGeneralSettings(tx);
    const now = new Date();
    await tx.insert(notificationPreferences).values({ id: WORKSPACE_ID, timeZone, updatedAt: now }).onConflictDoUpdate({ target: notificationPreferences.id, set: { timeZone, updatedAt: now } });
    await tx.update(workspaces).set({ timeZone, updatedAt: now }).where(eq(workspaces.id, WORKSPACE_ID));
    await persistSettings(tx, { followUpDays }, { applicationsTarget, conversationsTarget }, generalSettingsMessage(before, { timeZone, followUpDays, applicationsTarget, conversationsTarget }));
  });
  revalidateSettings();
}

export async function saveWorkspaceProfile(form: FormData) {
  await requireAgentControlSession();
  const values = normalizeWorkspaceInput({
    candidateId: form.get("candidateId"),
    displayName: form.get("displayName"),
    ownerName: form.get("ownerName"),
    assistantLabel: form.get("assistantLabel"),
    locale: form.get("locale"),
    timeZone: form.get("timeZone"),
  });
  await getDb().transaction(async (tx) => {
    const now = new Date();
    const [current] = await tx.select().from(workspaces).where(eq(workspaces.id, WORKSPACE_ID)).for("update").limit(1);
    const candidateInUse = current ? await workspaceCandidateLocked(current.candidateId, tx) : false;
    if (candidateInUse && current?.candidateId !== values.candidateId) {
      throw new Error("Candidate ID cannot be changed after agent work has started");
    }
    await tx.insert(workspaces).values({ id: WORKSPACE_ID, ...values, onboardingCompletedAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: workspaces.id, set: { ...values, onboardingCompletedAt: now, updatedAt: now } });
    await tx.insert(notificationPreferences).values({ id: WORKSPACE_ID, timeZone: values.timeZone, updatedAt: now })
      .onConflictDoUpdate({ target: notificationPreferences.id, set: { timeZone: values.timeZone, updatedAt: now } });
    await emitOwnerEvent(tx, "workspace_updated", { candidate_id: values.candidateId, locale: values.locale, time_zone: values.timeZone }, "Updated workspace identity.");
  });
  revalidatePath("/", "layout");
  redirect("/");
}

export async function createManualJob(form: FormData) {
  await requireAgentControlSession();
  const rawCompanyName = required(form, "company");
  if (!companyDisplayNameFitsStorage(rawCompanyName)) throw new Error("Company name must be 1 to 300 characters after normalization");
  const companyName = companyDisplayName(rawCompanyName);
  const title = required(form, "title").slice(0, 500);
  const location = form.get("location")?.toString().trim().slice(0, 500) || null;
  const descriptionMd = form.get("descriptionMd")?.toString().trim().slice(0, 100_000) || null;
  let url: string;
  try {
    const parsed = new URL(required(form, "url"));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    url = parsed.toString();
  } catch {
    throw new Error("Job URL must be a full http(s) link");
  }
  const dedupeKey = makeDedupeKey(companyName, title, location);
  const jobId = await getDb().transaction(async (tx) => {
    const [duplicate] = await tx.select({ id: jobs.id }).from(jobs).where(or(eq(jobs.url, url), eq(jobs.dedupeKey, dedupeKey))).limit(1);
    if (duplicate) throw new Error("This job is already in the pipeline");
    const identity = normalizeCompanyIdentity(companyName);
    let company: { id: string; name: string } | undefined;
    for (const slug of companySlugCandidates(companyName)) {
      const [existing] = await tx.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.slug, slug)).limit(1);
      if (existing) {
        if (normalizeCompanyIdentity(existing.name) === identity) { company = existing; break; }
        continue;
      }
      const [created] = await tx.insert(companies).values({ name: companyName, slug }).onConflictDoNothing({ target: companies.slug }).returning({ id: companies.id, name: companies.name });
      if (created) { company = created; break; }
      const [raced] = await tx.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.slug, slug)).limit(1);
      if (raced && normalizeCompanyIdentity(raced.name) === identity) { company = raced; break; }
    }
    if (!company) throw new Error("Could not create a unique company identity");
    const [job] = await tx.insert(jobs).values({ companyId: company.id, title, url, source: "manual", location, descriptionMd, dedupeKey }).returning({ id: jobs.id });
    await emitOwnerEvent(tx, "job_added", { job_id: job.id, source: "manual" }, `Added ${title} at ${companyName}.`, job.id);
    return job.id;
  });
  revalidatePath("/");
  revalidatePath("/pipeline");
  redirect(`/jobs/${jobId}`);
}

export async function createCvVariant(form: FormData) {
  await requireAgentControlSession();
  const name = cutText(required(form, "name"), 240);
  const summary = form.get("summary")?.toString().trim().slice(0, 1_000) || "";
  const contentMd = required(form, "contentMd").slice(0, 200_000);
  const slug = slugify(name).slice(0, 120);
  if (!slug) throw new Error("CV name must contain letters or numbers");
  await getDb().transaction(async (tx) => {
    const [existing] = await tx.select({ id: cvVariants.id }).from(cvVariants).where(eq(cvVariants.slug, slug)).limit(1);
    if (existing) throw new Error("A CV variant with this name already exists");
    const [variant] = await tx.insert(cvVariants).values({ slug, name, summary, contentMd }).returning({ id: cvVariants.id });
    await emitOwnerEvent(tx, "cv_created", { variant_id: variant.id, variant_slug: slug }, `Created CV variant ${name}.`);
  });
  revalidatePath("/cv");
  redirect(`/cv?variant=${slug}`);
}

export async function saveSearchPreferences(form: FormData) {
  await requireAgentControlSession();
  const patch: Partial<SearchSettingsValues> = {
    minimumFitScore: boundedInt(form, "minimumFitScore", 0, 100),
    targetRoles: tokens(form, "targetRoles", LIMITS.roles),
    languages: tokens(form, "languages", LIMITS.languages),
    excludedCompanies: tokens(form, "excludedCompanies", LIMITS.companies),
    excludedKeywords: tokens(form, "excludedKeywords", LIMITS.keywords),
    notesMd: cutText(form.get("notesMd")?.toString().trim() ?? "", 4000).trim() || null,
  };
  await getDb().transaction((tx) => persistSettings(tx, patch, undefined, "Updated what to look for."));
  revalidateSettings();
}

export async function saveLocationSettings(form: FormData) {
  await requireAgentControlSession();
  let rawLocations: unknown = [];
  try { rawLocations = JSON.parse(form.get("locationsJson")?.toString() || "[]"); } catch { throw new Error("Locations could not be read"); }
  let rawRemoteSearchLocations: unknown = [];
  try { rawRemoteSearchLocations = JSON.parse(form.get("remoteSearchLocationsJson")?.toString() || "[]"); } catch { throw new Error("Remote search locations could not be read"); }
  const locations = normalizeLocations(rawLocations);
  const workModes = form.getAll("workModes").map(String).filter((value) => WORK_MODES.some((mode) => mode.id === value));
  const remote = normalizeRemote({
    enabled: form.get("remoteEnabled") === "on",
    countries: form.getAll("remoteCountries").map(String),
    searchLocations: rawRemoteSearchLocations,
    includeWorldwide: form.get("includeWorldwide") === "on",
    includeUnspecified: form.get("includeUnspecified") === "on",
  });
  if (!locations.length && !remote.enabled) throw new Error("Add an office location or allow remote roles");
  if (remote.enabled && !remote.searchLocations.length && !locations.length) throw new Error("Add a remote search location");
  if (locations.length && !workModes.length) throw new Error("Pick at least one office work mode");
  await getDb().transaction((tx) => persistSettings(tx, { locations, workModes, remote }, undefined, "Updated locations."));
  revalidateSettings();
}

export async function saveScheduleSettings(form: FormData) {
  await requireAgentControlSession();
  const frequency = required(form, "frequency");
  if (!SCHEDULE_FREQUENCIES.some((option) => option.id === frequency)) throw new Error("Invalid frequency");
  const days = form.getAll("days").map(String).filter((day) => WEEKDAYS.some((option) => option.id === day));
  const input = { enabled: form.get("enabled") === "on", frequency, time: required(form, "time"), days, tailorCvSuggestions: form.get("tailorCvSuggestions") === "on" };
  await getDb().transaction((tx) => saveScheduleInTransaction(tx, input));
  revalidateSettings();
}

/** Returns a refusal instead of throwing it: production builds replace the text of a thrown error. */
export async function queueSearchNow(): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireAgentControlSession();
  let result: Awaited<ReturnType<typeof enqueueSearchTask>>;
  try {
    result = await enqueueSearchTask({ purpose: "search_now" });
  } catch (error) {
    if (error instanceof SearchRefusedError) return { ok: false, error: error.message };
    throw error;
  }
  if (result.created) schedulePostingRecheck(result.task.id);
  revalidatePath("/"); revalidatePath("/activity"); revalidatePath("/settings"); revalidatePath("/operator");
  return { ok: true };
}

export async function saveAgentExecution(form: FormData) {
  await requireAgentControlSession();
  const offered = selectableExecutors();
  const executor = (key: string): "hermes" | "codex" | "api" | "unassigned" => {
    const value = required(form, key);
    if (value !== "unassigned" && !(offered as string[]).includes(value)) throw new Error("Choose an executor this installation offers");
    return value as "hermes" | "codex" | "api" | "unassigned";
  };
  const sources = form.getAll("searchSources").map(String);
  if (sources.some((source) => !["watchlist", "public", "linkedin"].includes(source))) throw new Error("Choose only supported sources");
  // The direct model API runs public search only: no Watchlist sites, no LinkedIn.
  assertSearchExecutorSources(executor("searchExecutor"), sources);
  const execution = { searchExecutor: executor("searchExecutor"), evaluationExecutor: executor("evaluationExecutor"), searchSources: sources, maxPages: boundedInt(form, "maxPages", 1, 1_000), maxDetailFetches: boundedInt(form, "maxDetailFetches", 0, 10_000), maxDurationSeconds: boundedInt(form, "maxDurationSeconds", 60, 7200) };
  const maxJobs = boundedInt(form, "maxJobs", 1, 100);
  await getDb().transaction(async (tx) => {
    // Before any row lock, as every settings write does, so this cannot deadlock with a search-review Apply.
    await lockSettingsWriters(tx);
    await updateAgentExecutionSettings(execution, tx);
    await saveMaxJobsInTransaction(tx, maxJobs);
  });
  revalidateSettings();
}

export async function controlAgentTask(form: FormData) {
  await requireAgentControlSession();
  const id = required(form, "taskId");
  const operation = required(form, "operation");
  if (operation === "cancel") await cancelAgentTask(id, CANCELLED_IN_APP);
  else if (operation === "retry") await retryAgentTask(id);
  else if (operation === "assign") {
    const executor = required(form, "executor");
    if (!(selectableExecutors() as string[]).includes(executor) || (executor !== "hermes" && executor !== "codex" && executor !== "api")) throw new Error("Choose an executor this installation offers");
    await getDb().transaction(async (tx) => {
      // The direct model API runs only a public-only search, however the task was queued.
      const [queued] = await tx.select({ kind: agentTasks.kind, payload: agentTasks.payload }).from(agentTasks).where(eq(agentTasks.id, id)).limit(1).for("update");
      if (queued?.kind === "search_review" && executor !== "codex") throw new Error("A search review runs on the Codex assistant");
      if (queued?.kind === "linkedin_signin") throw new Error("A LinkedIn sign-in stays with the search assistant. Start a new one from Settings → Search.");
      if (queued?.kind === "search" && executor === "api" && !directApiCanRunSearch(queued.payload)) throw new Error("The direct model API runs public search only. Choose Codex or Hermes for this search.");
      // The same rule the task list uses for its choices.
      if (queued && !assignableExecutors(queued).includes(executor)) throw new Error("This task cannot run on that assistant");
      const [updated] = await tx.update(agentTasks).set({ executor, updatedAt: new Date() }).where(and(eq(agentTasks.id, id), eq(agentTasks.status, "queued"))).returning({ id: agentTasks.id });
      if (!updated) throw new Error("Only a queued task can be assigned");
      await emitOwnerEvent(tx, "agent_task_assigned", { task_id: id, executor }, `Assigned a task to ${executor === "api" ? "API" : executor === "codex" ? "Codex" : "Hermes"}.`);
    });
  } else throw new Error("Unknown task action");
  revalidatePath("/activity"); revalidatePath("/"); revalidatePath("/operator");
}

/** Settings → Search: open a hosted LinkedIn sign-in. Returns a message for the card instead of throwing when it cannot start. */
export async function connectLinkedin(): Promise<{ error?: string }> {
  await requireAgentControlSession();
  try {
    await startLinkedinSignin();
  } catch (error) {
    if (error instanceof LinkedinSigninUnavailable) return { error: error.message };
    throw error;
  }
  revalidatePath("/settings"); revalidatePath("/");
  return {};
}

export async function cancelLinkedinConnect(taskId: string) {
  await requireAgentControlSession();
  if (!/^[0-9a-f-]{36}$/i.test(taskId)) throw new Error("Unknown sign-in");
  await cancelLinkedinSignin(taskId);
  revalidatePath("/settings"); revalidatePath("/");
}

export async function resumeWorker(form: FormData) {
  await requireAgentControlSession();
  await resumeAgentWorker(required(form, "workerId"));
  revalidatePath("/activity"); revalidatePath("/"); revalidatePath("/operator");
}

/** Activity's Resume: lifts a usage-limit pause and reruns the work it held. */
export async function resumeAssistant() {
  await requireAgentControlSession();
  await resumeAfterUsageLimit();
  revalidatePath("/activity"); revalidatePath("/"); revalidatePath("/operator");
}

const AGENCY_STATUSES =["not_contacted", "contacted", "active", "dead"] as const;
const WATCHLIST_KINDS = ["company", "board", "alert"] as const;
const WATCHLIST_CADENCES = ["daily", "weekly"] as const;

function httpUrl(value: string | null | undefined, label: string) {
  const text = value?.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    return url.toString();
  } catch {
    throw new Error(`${label} must be a full http(s) link`);
  }
}

export async function addAgency(form: FormData) {
  await requireAgentControlSession();
  const name = cutText(required(form, "name"), 240);
  const status = (form.get("status")?.toString() || "not_contacted") as (typeof AGENCY_STATUSES)[number];
  if (!AGENCY_STATUSES.includes(status)) throw new Error("Invalid status");
  const website = httpUrl(form.get("website")?.toString(), "Website");
  const notesMd = form.get("notesMd")?.toString().trim() || null;
  const contactName = form.get("contactName")?.toString().trim();
  const contacts = contactName ? [{ name: contactName, role: form.get("contactRole")?.toString().trim() || undefined, email: form.get("contactEmail")?.toString().trim() || undefined }] : [];
  await getDb().transaction(async (tx) => {
    const [created] = await tx.insert(agencies).values({ name, status, website, notesMd, contacts, lastContactAt: status === "not_contacted" ? null : new Date() }).onConflictDoNothing({ target: agencies.name }).returning({ id: agencies.id });
    if (!created) throw new Error("That agency is already listed");
    await emitOwnerEvent(tx, "agency_added", { agency_id: created.id, name, status, website }, `Added agency ${name}.`);
  });
  revalidatePath("/agencies");
}

export async function updateAgency(form: FormData) {
  await requireAgentControlSession();
  const agencyId = required(form, "agencyId");
  const status = required(form, "status") as (typeof AGENCY_STATUSES)[number];
  if (!AGENCY_STATUSES.includes(status)) throw new Error("Invalid status");
  const notesMd = form.get("notesMd")?.toString().trim() || null;
  await getDb().transaction(async (tx) => {
    const [current] = await tx.select({ status: agencies.status, name: agencies.name }).from(agencies).where(eq(agencies.id, agencyId)).limit(1);
    if (!current) throw new Error("Agency not found");
    const touched = status !== current.status && status !== "not_contacted";
    await tx.update(agencies).set({ status, notesMd, ...(touched ? { lastContactAt: new Date() } : {}) }).where(eq(agencies.id, agencyId));
    await emitOwnerEvent(tx, "agency_updated", { agency_id: agencyId, status, notes_md: notesMd }, `Updated agency ${current.name}.`);
  });
  revalidatePath("/agencies");
}

/** Returns the new site's id and type so the Watchlist can show its row (DEV-132). */
export async function addWatchlistSource(form: FormData): Promise<{ id: string; kind: (typeof WATCHLIST_KINDS)[number] }> {
  await requireAgentControlSession();
  const label = cutText(required(form, "label"), 240);
  const url = httpUrl(required(form, "url"), "Link");
  const kind = required(form, "kind") as (typeof WATCHLIST_KINDS)[number];
  const cadence = required(form, "cadence") as (typeof WATCHLIST_CADENCES)[number];
  if (!WATCHLIST_KINDS.includes(kind) || !WATCHLIST_CADENCES.includes(cadence) || !url) throw new Error("Invalid source");
  const id = await getDb().transaction(async (tx) => {
    const [created] = await tx.insert(watchlistItems).values({ label, url, kind, cadence }).onConflictDoNothing({ target: watchlistItems.url }).returning({ id: watchlistItems.id });
    if (!created) throw new Error("That link is already watched");
    await emitOwnerEvent(tx, "watchlist_added", { watchlist_id: created.id, label, url, kind, cadence }, `Started watching ${label}.`);
    return created.id;
  });
  revalidatePath("/watchlist");
  return { id, kind };
}

export async function updateWatchlistSource(form: FormData) {
  await requireAgentControlSession();
  const sourceId = required(form, "sourceId");
  const cadence = required(form, "cadence") as (typeof WATCHLIST_CADENCES)[number];
  if (!WATCHLIST_CADENCES.includes(cadence)) throw new Error("Invalid cadence");
  await getDb().transaction(async (tx) => {
    const [row] = await tx.update(watchlistItems).set({ cadence }).where(eq(watchlistItems.id, sourceId)).returning({ label: watchlistItems.label });
    if (!row) throw new Error("Source not found");
    await emitOwnerEvent(tx, "watchlist_updated", { watchlist_id: sourceId, cadence }, `Checks ${row.label} ${cadence}.`);
  });
  revalidatePath("/watchlist");
}

export async function removeWatchlistSource(form: FormData) {
  await requireAgentControlSession();
  const sourceId = required(form, "sourceId");
  await getDb().transaction(async (tx) => {
    const [row] = await tx.delete(watchlistItems).where(eq(watchlistItems.id, sourceId)).returning({ label: watchlistItems.label });
    if (!row) throw new Error("Source not found");
    await emitOwnerEvent(tx, "watchlist_removed", { watchlist_id: sourceId }, `Stopped watching ${row.label}.`);
  });
  revalidatePath("/watchlist");
}

export async function uploadCvDocument(form: FormData) {
  await requireAgentControlSession();
  const variantId = required(form, "variantId");
  const file = form.get("document");
  if (!(file instanceof File) || file.size === 0) throw new Error("Choose a PDF file");
  if (file.size > 3 * 1024 * 1024) throw new Error("Keep the PDF under 3 MB");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("That file is not a PDF");
  const fileName = file.name.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 240) || "CV.pdf";
  const values = { fileName, contentBase64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex"), updatedAt: new Date() };
  await getDb().transaction(async (tx) => {
    const [variant] = await tx.select({ slug: cvVariants.slug }).from(cvVariants).where(eq(cvVariants.id, variantId)).limit(1);
    if (!variant) throw new Error("CV variant not found");
    await tx.insert(cvDocuments).values({ variantId, ...values }).onConflictDoUpdate({ target: cvDocuments.variantId, set: values });
    await emitOwnerEvent(tx, "cv_document_uploaded", { variant_id: variantId, variant_slug: variant.slug, file_name: fileName, sha256: values.sha256 }, `Uploaded the ${variant.slug} PDF.`);
  });
  revalidatePath("/cv");
}

export async function linkCvOriginal(form: FormData) {
  await requireAgentControlSession();
  const variantId = required(form, "variantId");
  const raw = form.get("documentUrl")?.toString().trim() ?? "";
  const id = raw ? driveFileId(raw) : null;
  if (raw && !id) throw new Error("Paste a Google Drive or Docs link");
  await getDb().transaction(async (tx) => {
    const [variant] = await tx.update(cvVariants).set({ driveFileId: id }).where(eq(cvVariants.id, variantId)).returning({ slug: cvVariants.slug });
    if (!variant) throw new Error("CV variant not found");
    await emitOwnerEvent(tx, "cv_source_linked", { variant_id: variantId, variant_slug: variant.slug, drive_file_id: id }, id ? `Linked the ${variant.slug} source file.` : `Removed the ${variant.slug} source link.`);
  });
  revalidatePath("/cv");
}

// ---------------------------------------------------------------------------
// Search review (DEV-127). The assistant asks and proposes; only these signed-in
// actions change settings, through persistSettings like any hand edit.

export type SearchReviewActionResult = ReviewActionResult;

function reviewHref(id: string) {
  return `/search-review/${id}`;
}

function revalidateReview(id?: string) {
  revalidatePath("/"); revalidatePath("/settings"); revalidatePath("/activity");
  if (id) revalidatePath(reviewHref(id));
}

/** Serializes owner actions on one review before any row lock (task tools never take it). */
async function lockReviewActions(tx: Tx, id: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`compass:search-review:${id}`}))`);
}

async function lockReviewTasks(tx: Tx, id: string) {
  if (!UUID_PATTERN.test(id)) return [];
  return tx.select().from(agentTasks).where(and(eq(agentTasks.kind, "search_review"),
    inArray(agentTasks.dedupeKey, [reviewTaskDedupeKey(id, "questions"), reviewTaskDedupeKey(id, "proposal")]))).for("update");
}


export async function startSearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const note = storableOwnerText(form.get("note")?.toString() ?? "", REVIEW_LIMITS.note) || null;
  return runReviewAction("start", async () => {
    const id = await getDb().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('compass:search-review'))`);
      const active = await getActiveSearchReview(tx);
      if (active) return active.id;
      const execution = await getAgentExecutionSettings(tx);
      if (execution.searchExecutor === "unassigned") throw new ReviewValidationError("Choose who runs searches and questions in Operator → Setup first");
      if (execution.searchExecutor !== "codex") throw new ReviewValidationError("A search review runs on the Codex assistant. Choose Codex for searches and questions in Operator → Setup first");
      const workspace = await getWorkspace(tx);
      const [review] = await tx.insert(searchReviews).values({ noteMd: note }).returning({ id: searchReviews.id });
      await enqueueAgentTask({
        kind: "search_review", executor: execution.searchExecutor, dedupeKey: reviewTaskDedupeKey(review.id, "questions"),
        payload: { candidateId: workspace.candidateId, reviewId: review.id, phase: "questions", budgets: { maxDurationSeconds: execution.maxDurationSeconds } },
      }, tx);
      // Notes and answers stay out of event payloads.
      await emitOwnerEvent(tx, "search_review_started", { review_id: review.id, has_note: Boolean(note) }, "Started a search review.");
      return review.id;
    });
    revalidateReview(id);
    return { ok: true, href: reviewHref(id) };
  });
}

export async function answerSearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const id = required(form, "reviewId");
  return runReviewAction("answer", async () => {
    await getDb().transaction(async (tx) => {
      await lockReviewActions(tx, id);
      const review = await lockReview(tx, id);
      if (review.status !== "questions") throw new ReviewValidationError("These questions were already answered");
      const questions = storedQuestions(review);
      // Question IDs come from the model, so keep them off Object.prototype.
      const selections: Record<string, string[]> = Object.create(null);
      const notes: Record<string, string> = Object.create(null);
      for (const question of questions) {
        selections[question.id] = form.getAll(`q:${question.id}`).map(String);
        notes[question.id] = form.get(`note:${question.id}`)?.toString() ?? "";
      }
      const answers = parseReviewAnswers(questions, { selections, notes, anythingElse: form.get("anythingElse")?.toString() ?? "" });
      const execution = await getAgentExecutionSettings(tx);
      const workspace = await getWorkspace(tx);
      const [questionTask] = await tx.select({ executor: agentTasks.executor }).from(agentTasks).where(eq(agentTasks.dedupeKey, reviewTaskDedupeKey(id, "questions"))).limit(1);
      // A review runs on Codex; keep the questions' executor if searches moved elsewhere meanwhile.
      const executor = execution.searchExecutor === "codex" ? execution.searchExecutor : questionTask?.executor ?? "codex";
      await tx.update(searchReviews).set({ answers, status: "proposal_pending", updatedAt: new Date() }).where(eq(searchReviews.id, id));
      await enqueueAgentTask({
        kind: "search_review", executor, dedupeKey: reviewTaskDedupeKey(id, "proposal"),
        payload: { candidateId: workspace.candidateId, reviewId: id, phase: "proposal", budgets: { maxDurationSeconds: execution.maxDurationSeconds } },
      }, tx);
      await emitOwnerEvent(tx, "search_review_answered", { review_id: id, answered: answers.answers.length, questions: questions.length }, "Answered the search review questions.");
    });
    revalidateReview(id);
    return { ok: true };
  });
}

export async function applySearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const id = required(form, "reviewId");
  const acceptedIds = form.getAll("accept").map(String);
  return runReviewAction("apply", async () => {
    const outcome = await getDb().transaction((tx) => applySearchReviewInTransaction(tx, id, acceptedIds));
    revalidateSettings(); revalidateReview(id);
    return { ok: true, message: outcome };
  });
}

export async function undoSearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const id = required(form, "reviewId");
  return runReviewAction("undo", async () => {
    await getDb().transaction((tx) => undoSearchReviewInTransaction(tx, id));
    revalidateSettings(); revalidateReview(id);
    return { ok: true, href: "/settings?tab=search&review=undone" };
  });
}

export async function retrySearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const id = required(form, "reviewId");
  return runReviewAction("retry", async () => {
    await getDb().transaction(async (tx) => {
      // Task rows before the review row: the same order as the assistant's task tools.
      await lockReviewActions(tx, id);
      const tasks = await lockReviewTasks(tx, id);
      const review = await lockReview(tx, id);
      const phase = review.status === "questions_pending" ? "questions" : review.status === "proposal_pending" ? "proposal" : null;
      if (!phase) throw new ReviewValidationError("This review is not waiting for the assistant");
      const task = tasks.find((candidate) => candidate.dedupeKey === reviewTaskDedupeKey(id, phase));
      if (!task) throw new ReviewValidationError("This review has no assistant task to retry");
      if (["queued", "running"].includes(task.status)) return;
      await retryAgentTask(task.id, undefined, tx);
    });
    revalidateReview(id);
    return { ok: true };
  });
}

export async function dismissSearchReview(form: FormData): Promise<SearchReviewActionResult> {
  await requireAgentControlSession();
  const id = required(form, "reviewId");
  return runReviewAction("dismiss", async () => {
    await getDb().transaction(async (tx) => {
      // After any Send answers has committed its proposal task; task rows before the review row.
      await lockReviewActions(tx, id);
      const tasks = await lockReviewTasks(tx, id);
      const review = await lockReview(tx, id);
      if (!isActiveReviewStatus(review.status)) throw new ReviewValidationError("This review is already closed");
      for (const task of tasks) if (["queued", "running", "waiting_for_user"].includes(task.status)) await cancelAgentTask(task.id, "Search review dismissed", undefined, tx);
      await tx.update(searchReviews).set({ status: "dismissed", closedAt: new Date(), updatedAt: new Date() }).where(eq(searchReviews.id, id));
      await emitOwnerEvent(tx, "search_review_dismissed", { review_id: id }, "Dismissed a search review.");
    });
    revalidateReview(id);
    return { ok: true, href: "/settings?tab=search&review=dismissed" };
  });
}
