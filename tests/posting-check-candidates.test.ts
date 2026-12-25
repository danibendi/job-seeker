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
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

  afterAll(async () => {
    if (companyId) {
      await db.getDb().delete(schema.jobs).where(eq(schema.jobs.companyId, companyId));
      await db.getDb().delete(schema.companies).where(eq(schema.companies.id, companyId));
    }
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  it("gives none of a run's places to LinkedIn roles whose source has white space around it", async () => {
    const now = Date.now();
    const role = (name: string, source: string, discoveredAt: Date) => ({
      companyId, title: `Role ${name}`, url: `https://careers.candidate-check.example/${tag}/${name}`, source, status: "sourced" as const,
      dedupeKey: `candidate-check-${tag}-${name}`, discoveredAt,
    });
    // A full run's worth of roles the check never fetches, each older than the one it should fetch and so ahead of it in the order.
    const never = Array.from({ length: RUN_SIZE }, (_, index) => role(`linkedin-${index}`, index % 2 ? " LinkedIn " : "\tlinkedin ", new Date(now - 86_400_000 - index * 1_000)));
    await db.getDb().insert(schema.jobs).values(never);
    const [due] = await db.getDb().insert(schema.jobs).values(role("public", "Employer careers site", new Date(now - 3_600_000))).returning({ id: schema.jobs.id });

    const fetched: string[] = [];
    await checks.recheckSavedPostings({ check: async ({ url: address }) => { fetched.push(address); return "unknown"; } });

    const rows = await db.getDb().select({ id: schema.jobs.id, checkedAt: schema.jobs.postingCheckedAt }).from(schema.jobs).where(eq(schema.jobs.companyId, companyId));
    expect(fetched.filter((address) => address.includes(tag))).toEqual([`https://careers.candidate-check.example/${tag}/public`]);
    expect(rows.find((row) => row.id === due.id)?.checkedAt).not.toBeNull();
    expect(rows.filter((row) => row.id !== due.id && row.checkedAt !== null)).toEqual([]);
  }, 60_000);
});
