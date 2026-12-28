import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getDb, hasDatabase } from "@/db";
import { jobPostingOpens, jobs } from "@/db/schema";
import { asksDidYouApply, postingOpenedAt } from "@/lib/review";
import { safeHttpUrl } from "@/lib/safe-url";

export const dynamic = "force-dynamic";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Opens a role's original posting. A server redirect rather than a script, so it
 * also works from the installed app. When the role is to review, saved for later
 * or shortlisted, it records the opening so Home can ask "Did you apply?".
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!GUID.test(id) || !hasDatabase()) return NextResponse.redirect(new URL("/pipeline", request.url));
  // Under the role's row lock, like answering the question, so an opening never lands mid-answer.
  const job = await getDb().transaction(async (tx) => {
    const [row] = await tx.select({ url: jobs.url, status: jobs.status, statusChangedAt: jobs.statusChangedAt, triagedAt: jobs.triagedAt }).from(jobs).where(eq(jobs.id, id)).limit(1).for("update");
    if (!row || !safeHttpUrl(row.url) || !asksDidYouApply(row.status)) return row;
    const [last] = await tx.select({ answeredAt: jobPostingOpens.answeredAt }).from(jobPostingOpens).where(eq(jobPostingOpens.jobId, id)).limit(1);
    // Dated after the role's last move, review and answer, so this opening always raises the question.
    const openedAt = postingOpenedAt(row, last?.answeredAt, new Date());
    await tx.insert(jobPostingOpens).values({ jobId: id, openedAt }).onConflictDoUpdate({ target: jobPostingOpens.jobId, set: { openedAt } });
    return row;
  });
  if (!job) return NextResponse.redirect(new URL("/pipeline", request.url));
  const target = safeHttpUrl(job.url);
  if (!target) return NextResponse.redirect(new URL(`/jobs/${id}`, request.url));
  if (asksDidYouApply(job.status)) revalidatePath("/");
  const response = NextResponse.redirect(target, 303);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

/** Link checkers send HEAD: answer without recording an opening (Next would otherwise run GET). */
export async function HEAD(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return NextResponse.redirect(new URL(GUID.test(id) ? `/jobs/${id}` : "/pipeline", request.url), 303);
}
