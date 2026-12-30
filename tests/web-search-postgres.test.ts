/**
 * The web search plan, its proof and its report against a real PostgreSQL database. Runs only
 * with an explicitly disposable database:
 *
 *   JOB_SEEKER_DISPOSABLE_DATABASE=true JOB_SEEKER_TEST_DATABASE_URL=postgres://… npx vitest run tests/web-search-postgres.test.ts
 *
 * The database must be migrated. The test changes the search preferences and adds searches and
 * jobs of its own (fictional names, .example addresses), and puts everything back before and
 * after it runs. Never point it at real data.
 */
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSearchReport } from "../src/lib/web-search-report";

const url = process.env.JOB_SEEKER_TEST_DATABASE_URL;
const enabled = Boolean(url) && process.env.JOB_SEEKER_DISPOSABLE_DATABASE === "true";
const TASK = "5ea2c400-0000-4000-8000-";
const LONDON = { city: "London", country: "GB", radiusKm: 40 };

describe.skipIf(!enabled)("Web search reports on PostgreSQL", () => {
  let sql: ReturnType<typeof postgres>;
  let tasks: typeof import("../src/lib/agent-tasks");
  let contract: typeof import("../src/lib/agent-task-contract");
  let capabilities: typeof import("../src/lib/task-capabilities");
  let web: typeof import("../src/lib/web-search-store");
  let settings: typeof import("../src/lib/search-settings-store");
  let savedUrl: string | undefined;
  let savedSettings: postgres.Row | undefined;
  let next = 1;

  async function removeFixtures() {
    await sql`delete from watchlist_items where url like 'https://%.web-search-test.example/%'`;
    await sql`delete from activity_log where payload->>'task_id' like ${`${TASK}%`}`;
    await sql`delete from events_outbox where payload->>'task_id' like ${`${TASK}%`}`;
    await sql`delete from agent_tasks where id::text like ${`${TASK}%`}`;
    await sql`delete from jobs where url like 'https://%.web-search-test.example/%'`;
    await sql`delete from companies where slug like 'web-search-test-%'`;
  }

  /** Two places' worth of pairs for each role: hybrid and remote in London. Each test uses roles of its own, so its plans share no history. */
  async function prefer(roles: string[], changes: { locations?: unknown[]; remote?: boolean } = {}) {
    const remote = { enabled: changes.remote ?? true, countries: ["GB"], searchLocations: [LONDON], includeWorldwide: false, includeUnspecified: false };
    await sql`update search_settings set target_roles = ${roles}, locations = ${sql.json((changes.locations ?? [LONDON]) as postgres.JSONValue)}, work_modes = ${["hybrid"]}, remote = ${sql.json(remote)} where id = 'owner'`;
  }

  beforeAll(async () => {
    savedUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    sql = postgres(url!, { max: 2 });
    tasks = await import("../src/lib/agent-tasks");
    contract = await import("../src/lib/agent-task-contract");
    capabilities = await import("../src/lib/task-capabilities");
    web = await import("../src/lib/web-search-store");
    settings = await import("../src/lib/search-settings-store");
    await removeFixtures();
    await sql`insert into search_settings (id) values ('owner') on conflict do nothing`;
    [savedSettings] = await sql`select target_roles, locations, work_modes, remote from search_settings where id = 'owner'`;
  });

  afterAll(async () => {
    if (sql) {
      if (savedSettings) await sql`update search_settings set target_roles = ${savedSettings.target_roles}, locations = ${sql.json(savedSettings.locations)}, work_modes = ${savedSettings.work_modes}, remote = ${sql.json(savedSettings.remote)} where id = 'owner'`;
      await removeFixtures();
      await sql.end();
    }
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  type Vacancy = { link: string; company: string; title: string; place?: string; decision: "saved" | "already_known" | "skipped"; job_id?: string; reason?: "location" | "closed" | "fit" };

  /** One claimed search, with the worker's and the assistant's sides of it. */
  async function search(payload: Record<string, unknown> = { sources: ["public"] }) {
    const id = `${TASK}${String(next++).padStart(12, "0")}`;
    const claim = async (attempt: number) => {
      const token = `web-search-test-token-${id}-${attempt}`;
      await sql`insert into agent_tasks (id, kind, executor, status, dedupe_key, payload, attempt_count, max_attempts, claimed_by, claim_token_hash, lease_expires_at, started_at)
        values (${id}, 'search', 'codex', 'running', ${`web-search-test:${id}`}, ${sql.json(payload as postgres.JSONValue)}, ${attempt}, 3, 'synthetic-worker', ${contract.sha256OpaqueToken(token)}, now() + interval '10 minutes', now())
        on conflict (id) do update set status = 'running', attempt_count = excluded.attempt_count, claimed_by = excluded.claimed_by, claim_token_hash = excluded.claim_token_hash, lease_expires_at = excluded.lease_expires_at, started_at = excluded.started_at`;
      return { workerId: "synthetic-worker", claimToken: token };
    };
    let attempt = 1;
    let grant = await claim(attempt);
    const inTask = <T>(run: Parameters<typeof capabilities.withTask<T>>[2]) => capabilities.withTask({ task_id: id, attempt }, { token: grant.claimToken }, run);
    const update = (input: Partial<Parameters<typeof web.updateWebSearch>[2]>) => web.updateWebSearch(id, grant, { event: "progress", searches: [], pages: [], failed_calls: 0, ...input });
    return {
      id, update,
      start: (input: Partial<Parameters<typeof web.updateWebSearch>[2]> = {}) => update({ event: "start", time_limit_seconds: 1_200, ...input }),
      again: async () => { attempt += 1; grant = await claim(attempt); },
      plan: async () => (await inTask(async (task, tx) => web.webSearchTaskContext(task, await settings.loadEffectiveSearchPolicy(tx), tx)) as { searches: Array<{ search_id: string; role: string; work: unknown; missed_last_time?: boolean }>; searches_left: number; waiting_for_the_next_search: number; skipped?: string }),
      record: (search_id: string, query: string, vacancies: Vacancy[] = [], outcome?: "blocked") => inTask((task, tx) => web.recordWebSearch(task, { search_id, query, outcome: outcome ?? (vacancies.length ? "results" : "no_results"), vacancies }, tx)),
      /** A job this search saved, as save_job leaves it behind. */
      save: async (company: string, title: string) => {
        const slug = `${company}-${title}`.toLowerCase().replaceAll(" ", "-");
        const link = `https://careers.web-search-test.example/${slug}`;
        const [employer] = await sql`insert into companies (name, slug) values (${`${company} (web search test)`}, ${`web-search-test-${slug}`}) returning id`;
        const [{ id: jobId }] = await sql`insert into jobs (company_id, title, status, url, source, dedupe_key) values (${employer.id}, ${title}, 'sourced', ${link}, 'Employer website', ${`web-search-test:${slug}`}) returning id`;
        await sql`insert into activity_log (actor, type, job_id, message, payload) values ('assistant', 'job_discovered', ${jobId}, 'Synthetic job.', ${sql.json({ task_id: id, search_task_id: id })})`;
        await inTask(async (task, tx) => (await import("../src/lib/watchlist-checks")).rememberSearchJob(tx, task, jobId));
        return { link, company, title, decision: "saved" as const, job_id: jobId as string };
      },
      complete: (result: Record<string, unknown> = {}) => tasks.completeAgentTask(id, grant, { summary: "Synthetic search finished.", ...result }),
      fail: (retryable = false) => tasks.failAgentTask(id, grant, "Synthetic failure.", { retryable }),
      report: async () => (await sql`select report from web_search_runs where task_id = ${id}`)[0]?.report as WebSearchReport | null | undefined,
    };
  }

  const skip = (name: string, reason: Vacancy["reason"] = "location"): Vacancy => ({ link: `https://careers.web-search-test.example/${name}`, company: `Company ${name}`, title: "Synthetic role", decision: "skipped", reason });
  const states = (report: WebSearchReport | null | undefined) => report?.pairs.map((pair) => pair.state);

  /** Runs every planned search: the worker sees it, then the assistant records it. */
  async function runAll(run: Awaited<ReturnType<typeof search>>, from = 0) {
    const { searches } = await run.plan();
    for (const [index, pair] of searches.entries()) {
      await run.update({ searches: [{ n: from + index + 1, query: `words ${pair.search_id}` }] });
      await run.record(pair.search_id, `words ${pair.search_id}`, [skip(`${pair.search_id}`)]);
    }
  }

  it("counts a pair when both sides agree, each vacancy once, and says so in the result", async () => {
    await prefer(["Agreed Role A", "Agreed Role B"]);
    const run = await search();
    expect(await run.start()).toEqual({ state: "planned", searches: 4, searches_left: 12 });
    const { searches } = await run.plan();
    expect(searches.map(({ role, work }) => [role, work])).toEqual([["Agreed Role A", ["hybrid"]], ["Agreed Role B", ["hybrid"]], ["Agreed Role A", "remote"], ["Agreed Role B", "remote"]]);
    const job = await run.save("Northwind", "Agreed Role A");
    await run.update({ searches: [{ n: 1, query: "“Agreed Role A” hybrid, London" }], pages: [job.link, "https://careers.web-search-test.example/closed"] });
    const reply = await run.record(searches[0].search_id, "agreed role a hybrid london", [job, skip("closed", "closed"), skip("far")]);
    expect(reply).toMatchObject({ outcome: "recorded", confirmed: true, searches_left: 11, next_search: { search_id: searches[1].search_id } });
    await run.update({ searches: [2, 3, 4].map((n) => ({ n, query: `query ${n}` })) });
    await run.record(searches[1].search_id, "query 2", [{ ...job }, skip("far")]);
    await run.record(searches[2].search_id, "query 3");
    expect(await run.record(searches[3].search_id, "query 4")).toMatchObject({ next_search: null, stop: "plan_finished" });
    const { task } = await run.complete();
    expect(task.result?.web_search_coverage).toEqual({ planned: 4, checked: 4, live_searches: 4, complete: true, reason: null, new_matches: 1, already_known: 0, skipped: 2 });
    expect(await run.report()).toMatchObject({ known: true, searches: 4, reason: null, vacancies: { distinct: 3, opened: 2, new: 1, known: 0, skipped: { closed: 1, location: 1 } } });
    // Neither words nor links are kept, only hashes and counts.
    const [stored] = await sql`select (select jsonb_agg(to_jsonb(p)) from web_search_pairs p where task_id = ${run.id})::text || (select to_jsonb(r) from web_search_runs r where task_id = ${run.id})::text || (select jsonb_agg(to_jsonb(v)) from web_search_vacancies v join web_search_pairs p on p.id = v.pair_id where p.task_id = ${run.id})::text as text`;
    expect(stored.text).not.toMatch(/web-search-test\.example|query \d|Northwind/);
    // The same completion sent again returns the same result.
    expect((await run.complete()).replayed).toBe(true);
  });

  it("changes nothing when either side repeats itself", async () => {
    await prefer(["Replayed Role"]);
    const run = await search();
    await run.start();
    const { searches } = await run.plan();
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(await run.update({ searches: [{ n: 1, query: "replayed words" }], failed_calls: 0 })).toMatchObject({ searches_left: 11 });
      expect(await run.record(searches[0].search_id, "replayed words", [skip("one")])).toMatchObject({ confirmed: true });
    }
    // A confirmed search is not replaced by one nobody saw, and one live search counts for one pair.
    expect(await run.record(searches[0].search_id, "other words", [skip("two")])).toMatchObject({ outcome: "already_recorded", confirmed: true });
    await expect(run.record(searches[1].search_id, "Replayed words!", [skip("three")])).rejects.toThrow(/already recorded for another role and place/);
    await run.complete();
    expect(await run.report()).toMatchObject({ searches: 1, vacancies: { distinct: 1 } });
  });

  it("ends as partly done when the proof is missing, whatever the assistant claims", async () => {
    await prefer(["Unproven Role"]);
    const run = await search();
    await run.start();
    const { searches } = await run.plan();
    expect(await run.record(searches[0].search_id, "never searched", [skip("claimed")])).toMatchObject({ confirmed: false, note: expect.stringContaining("not reported") });
    await run.update({ failed_calls: 1 });
    await run.record(searches[1].search_id, "refused words", [], "blocked");
    const { task } = await run.complete({ status: "succeeded", web_search_coverage: { complete: true } });
    expect(tasks.isPartialSearchResult(task.result)).toBe(true);
    const report = await run.report();
    expect(states(report)).toEqual(["unconfirmed", "blocked"]);
    // An unconfirmed claim adds nothing to the totals.
    expect(report).toMatchObject({ reason: "blocked", vacancies: { distinct: 0, skipped: {} } });
  });

  it("refuses vacancies the app cannot back up", async () => {
    await prefer(["Checked Role"]);
    const run = await search();
    await run.start();
    const [{ search_id }] = (await run.plan()).searches;
    await expect(run.record(search_id, "words", [{ ...skip("x"), decision: "saved" }])).rejects.toThrow(/needs the job_id/);
    await expect(run.record(search_id, "words", [{ ...skip("x"), decision: "saved", job_id: "00000003-0000-4000-8000-000000000001" }])).rejects.toThrow(/save_job returned to this search/);
    await expect(run.record(search_id, "words", [{ ...skip("x"), reason: undefined }])).rejects.toThrow(/needs a reason/);
    await expect(run.record("5ea2c400-0000-4000-8000-ffffffffffff", "words")).rejects.toThrow(/not one of this search's web searches/);
  });

  it("shares searches and progress between attempts, and keeps both when the last one fails", async () => {
    await prefer(["Retried Role A", "Retried Role B"]);
    const run = await search();
    await run.start({ max_searches: 5 });
    const { searches } = await run.plan();
    await run.update({ searches: [{ n: 1, query: "first" }, { n: 2, query: "a second try" }] });
    await run.record(searches[0].search_id, "first", [skip("kept")]);
    await run.fail(true);
    expect(await run.report()).toBeNull();
    await run.again();
    expect(await run.start({ max_searches: 5 })).toMatchObject({ state: "planned", searches_left: 3 });
    const retry = await run.plan();
    expect(retry.searches.map(({ search_id }) => search_id)).toEqual(searches.slice(1).map(({ search_id }) => search_id));
    // The numbering starts again with each attempt.
    await run.update({ searches: [{ n: 1, query: "second" }] });
    await run.record(searches[1].search_id, "second");
    await run.fail();
    expect(await run.report()).toMatchObject({ known: true, searches: 3, reason: "stopped_early", vacancies: { distinct: 1 } });
    expect(states(await run.report())).toEqual(["checked", "checked", "untried", "untried"]);
  });

  it("makes a new plan when the preferences change, and still counts the searches used", async () => {
    await prefer(["Old Role", "Kept Role"]);
    const run = await search();
    await run.start();
    const before = await run.plan();
    await run.update({ searches: [{ n: 1, query: "old words" }] });
    await prefer(["New Role", "Kept Role"]);
    await expect(run.record(before.searches[0].search_id, "old words")).rejects.toThrow(/policy changed/);
    const after = await run.plan();
    expect(after.searches.map(({ role }) => role)).toEqual(["New Role", "Kept Role", "New Role", "Kept Role"]);
    expect(after.searches_left).toBe(11);
    await runAll(run, 1);
    await run.complete();
    const report = await run.report();
    expect(report?.pairs.some((pair) => pair.role === "Old Role")).toBe(false);
    expect(report).toMatchObject({ searches: 5, reason: null });
  });

  it("takes up what the last search left first, and leaves that search's report alone", async () => {
    await prefer(["Gap Role A", "Gap Role B"]);
    const first = await search();
    await first.start();
    const { searches } = await first.plan();
    await first.update({ searches: [{ n: 1, query: "one" }, { n: 2, query: "two" }] });
    await first.record(searches[0].search_id, "one", [skip("a")]);
    await first.record(searches[1].search_id, "two", [skip("b")]);
    await first.update({ event: "stop", stopped: "time_limit" });
    const { task } = await first.complete({ status: "partial", stopped: "time_limit" });
    expect(task.result?.web_search_coverage).toMatchObject({ checked: 2, complete: false, reason: "time_limit" });
    const stored = await first.report();

    const second = await search();
    await second.start();
    expect((await second.plan()).searches.map(({ role, work, missed_last_time }) => [role, work === "remote", missed_last_time ?? false])).toEqual([
      ["Gap Role A", true, true], ["Gap Role B", true, true], ["Gap Role A", false, false], ["Gap Role B", false, false],
    ]);
    await runAll(second);
    await second.complete();
    expect((await second.report())?.pairs.map((pair) => pair.missed)).toEqual([true, true, false, false]);
    expect((await second.report())?.previousRunAt).not.toBeNull();
    expect(await first.report()).toEqual(stored);
  });

  it("leaves the pairs beyond its limit for the next search and reports searches past it", async () => {
    await prefer(["Many A", "Many B", "Many C", "Many D", "Many E", "Many F", "Many G", "Many H"]);
    const run = await search();
    expect(await run.start({ max_searches: 50 })).toMatchObject({ searches: 16, searches_left: 12 });
    const plan = await run.plan();
    expect([plan.searches.length, plan.waiting_for_the_next_search]).toEqual([12, 4]);
    await runAll(run);
    await run.update({ searches: [13, 14].map((n) => ({ n, query: `extra ${n}` })) });
    await run.complete({ stopped: "search_limit" });
    expect(await run.report()).toMatchObject({ limit: 12, searches: 14, reason: "search_limit" });
    expect(states(await run.report())?.filter((state) => state === "checked")).toHaveLength(12);
  });

  it("tells the assistant to stop near the time limit, or when the limit on postings is used up", async () => {
    await prefer(["Limited Role"]);
    const late = await search();
    await late.start({ time_limit_seconds: 59 });
    const [first] = (await late.plan()).searches;
    await late.update({ searches: [{ n: 1, query: "late" }] });
    expect(await late.record(first.search_id, "late")).toMatchObject({ stop: "time_limit", next_search: null, seconds_left: 0 });
    await late.complete();
    expect(await late.report()).toMatchObject({ reason: "time_limit" });

    const full = await search();
    await full.start({ max_postings: 1 });
    const [pair] = (await full.plan()).searches;
    await full.update({ searches: [{ n: 1, query: "full" }], pages: ["https://careers.web-search-test.example/opened"] });
    expect(await full.record(pair.search_id, "full")).toMatchObject({ stop: "posting_limit", postings_left: 0 });
    await full.fail();
  });

  it("counts a job from a Watchlist site as known, so the two never add up to more than was saved", async () => {
    await prefer(["Shared Role"]);
    const run = await search({ sources: ["public", "watchlist"] });
    await run.start();
    const [{ search_id }] = (await run.plan()).searches;
    const job = await run.save("Contoso", "Shared Role");
    const [site] = await sql`insert into watchlist_items (label, url, kind, cadence) values ('Contoso', 'https://careers.web-search-test.example/', 'company', 'daily') returning id`;
    await sql`insert into watchlist_roles (watchlist_item_id, external_id, title, url, first_seen_at, last_seen_at, decision, job_id, decided_by_task_id) values (${site.id}, ${job.link}, 'Shared Role', ${job.link}, now(), now(), 'saved', ${job.job_id}, ${run.id})`;
    await run.update({ searches: [{ n: 1, query: "shared" }] });
    await run.record(search_id, "shared", [{ ...job, decision: "already_known" }]);
    await run.complete();
    expect(await run.report()).toMatchObject({ vacancies: { distinct: 1, new: 0, known: 1 } });
  });

  it("keeps no report for a search that follows no plan, and explains one with nothing to plan", async () => {
    await prefer(["Plain Role"]);
    const plain = await search();
    expect(await plain.plan()).toBeNull();
    expect((await plain.complete()).task.result).not.toHaveProperty("web_search_coverage");
    const other = await search({ sources: ["watchlist"] });
    expect(await other.start()).toEqual({ state: "off" });
    await other.complete();

    await prefer([]);
    const empty = await search();
    expect(await empty.start()).toMatchObject({ state: "skipped", reason: "no_roles", message: "Web search skipped: no target roles set." });
    expect((await empty.plan()).skipped).toBe("No target roles set");
    const { task } = await empty.complete();
    expect(task.result?.web_search_coverage).toEqual({ skipped_reason: "no_roles" });
    expect(tasks.isPartialSearchResult(task.result)).toBe(false);
  });

  it("admits it knows nothing when a search ended before either side said anything", async () => {
    await prefer(["Silent Role"]);
    const run = await search();
    await run.start();
    await tasks.cancelAgentTask(run.id);
    expect(await run.report()).toMatchObject({ known: false });
    // The claim is over: neither side can add to it.
    await expect(run.update({ searches: [{ n: 1, query: "late" }] })).rejects.toThrow(/invalid or expired/);
  });
});
