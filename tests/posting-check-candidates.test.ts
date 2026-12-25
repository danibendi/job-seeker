/**
 * Which saved roles a posting check takes, against a real PostgreSQL database.
 * Runs only with an explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/posting-check-candidates.test.ts
 *
 * The database must be migrated. The test adds one company with its roles and removes
 * them again, but the check it runs looks at every saved role, so never point it at real data.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";

/** The most roles one run takes (MAX_ROLES_PER_RUN in posting-checks.ts). */
const RUN_SIZE = 200;

describe.skipIf(!enabled)("posting check candidates on PostgreSQL", () => {
  let db: typeof import("../src/db");
  let schema: typeof import("../src/db/schema");
  let checks: typeof import("../src/lib/posting-checks");
  let savedUrl: string | undefined;
  let companyId = "";
  const tag = randomUUID();

  beforeAll(async () => {
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    db = await import("../src/db");
    schema = await import("../src/db/schema");
    checks = await import("../src/lib/posting-checks");
    const [company] = await db.getDb().insert(schema.companies).values({ name: `Candidate Check Co ${tag}`, slug: `candidate-check-${tag}` }).returning({ id: schema.companies.id });
    companyId = company.id;
  });

  // Each case starts without the roles of the one before: a role checked "today" is due again once the
  // workspace's day changes, so roles left over would be fetched by a later case in a run that crosses midnight.
  afterEach(async () => {
    if (companyId) await db.getDb().delete(schema.jobs).where(eq(schema.jobs.companyId, companyId));
  });

  afterAll(async () => {
    if (companyId) await db.getDb().delete(schema.companies).where(eq(schema.companies.id, companyId));
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  // Each case is a full run's worth of roles the check neither fetches nor moves, each older than the role it
  // should fetch and so ahead of it in the order. The first two have white space around the source.
  it.each([
    { name: "linkedin", sources: [" LinkedIn ", "\tlinkedin\u00a0"], daysOld: 1, address: (path: string) => `https://careers.candidate-check.example/${path}` },
    // Old enough for the 30-day move, which never applies to a role the owner added; on LinkedIn, so never fetched either.
    { name: "manual", sources: [" Manual ", "manual\u00a0"], daysOld: 40, address: (path: string) => `https://www.linkedin.com/jobs/view/${path}` },
    // LinkedIn by its address alone, written in ways only a URL parser reads: a user name, or a user name, password and port, before the host.
    { name: "userinfo", sources: ["Web", "Employer careers site"], daysOld: 1, address: (path: string) => (path.endsWith("0") ? `https://a.b:c@linkedin.com:443/jobs/view/${path}` : `https://x@linkedin.com/jobs/view/${path}`) },
  ])("gives none of a run's places to $name roles the check leaves alone", async ({ name, sources, daysOld, address }) => {
    const now = Date.now();
    const role = (key: string, url: string, source: string, discoveredAt: Date) => ({
      companyId, title: `Role ${key}`, url, source, status: "sourced" as const, dedupeKey: `candidate-check-${tag}-${key}`, discoveredAt,
    });
    const never = Array.from({ length: RUN_SIZE }, (_, index) => role(`${name}-${index}`, address(`${tag}/${name}-${index}`), sources[index % 2], new Date(now - daysOld * 86_400_000 - index * 1_000)));
    await db.getDb().insert(schema.jobs).values(never);
    const publicUrl = `https://careers.candidate-check.example/${tag}/${name}-public`;
    const [due] = await db.getDb().insert(schema.jobs).values(role(`${name}-public`, publicUrl, "Employer careers site", new Date(now - 3_600_000))).returning({ id: schema.jobs.id });

    const fetched: string[] = [];
    await checks.recheckSavedPostings({ check: async ({ url: fetchedUrl }) => { fetched.push(fetchedUrl); return "unknown"; } });

    const rows = await db.getDb().select({ id: schema.jobs.id, url: schema.jobs.url, status: schema.jobs.status, checkedAt: schema.jobs.postingCheckedAt }).from(schema.jobs).where(eq(schema.jobs.companyId, companyId));
    const mine = rows.filter((row) => row.url.includes(`${tag}/${name}-`));
    expect(fetched.filter((fetchedUrl) => fetchedUrl.includes(tag))).toEqual([publicUrl]);
    expect(mine.find((row) => row.id === due.id)?.checkedAt).not.toBeNull();
    expect(mine.filter((row) => row.id !== due.id && (row.checkedAt !== null || row.status !== "sourced"))).toEqual([]);
  }, 60_000);

  it("moves a LinkedIn role not seen open for 30 days without fetching it", async () => {
    const [old] = await db.getDb().insert(schema.jobs).values({
      companyId, title: "Role aged", url: `https://www.linkedin.com/jobs/view/${tag}-aged`, source: " LinkedIn ", status: "sourced" as const,
      dedupeKey: `candidate-check-${tag}-aged`, discoveredAt: new Date(Date.now() - 40 * 86_400_000),
    }).returning({ id: schema.jobs.id });

    const fetched: string[] = [];
    await checks.recheckSavedPostings({ check: async ({ url: fetchedUrl }) => { fetched.push(fetchedUrl); return "unknown"; } });

    const [row] = await db.getDb().select({ status: schema.jobs.status, reason: schema.jobs.postingMovedReason, checkedAt: schema.jobs.postingCheckedAt }).from(schema.jobs).where(eq(schema.jobs.id, old.id));
    expect(fetched.filter((fetchedUrl) => fetchedUrl.includes(tag))).toEqual([]);
    expect(row).toMatchObject({ status: "archived", checkedAt: null });
    expect(row.reason).not.toBeNull();
  }, 60_000);
});
