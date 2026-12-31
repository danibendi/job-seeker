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
import { randomUUID } from "node:crypto";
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
  /** Watchlist roles of others that a test set aside. */
  let waitingRoles: string[] = [];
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
  async function prefer(roles: string[], changes: { locations?: unknown[]; remote?: boolean; workModes?: string[] } = {}) {
    const remote = { enabled: changes.remote ?? true, countries: ["GB"], searchLocations: [LONDON], includeWorldwide: false, includeUnspecified: false };
    await sql`update search_settings set target_roles = ${roles}, locations = ${sql.json((changes.locations ?? [LONDON]) as postgres.JSONValue)}, work_modes = ${changes.workModes ?? ["hybrid"]}, remote = ${sql.json(remote)} where id = 'owner'`;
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
      if (waitingRoles.length) await sql`update watchlist_roles set decision = 'pending' where id in ${sql(waitingRoles)}`;
      await removeFixtures();
      await sql.end();
    }
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  });

  type Vacancy = { link: string; company: string; title: string; place?: string; decision: "saved" | "already_known" | "skipped"; job_id?: string; opened_link?: string; reason?: "location" | "closed" | "fit" | "unverified" };
  /** A web call as the worker reports it. Without a plan it began under the one read last. */
  type Call = { n: number; query: string; failed?: boolean; plan?: number };
  type Update = Omit<Partial<Parameters<typeof web.updateWebSearch>[2]>, "searches"> & { searches?: Call[] };

  /** One claimed search, with the worker's and the assistant's sides of it. */
  async function search(payload: Record<string, unknown> = { sources: ["public"] }) {
    const id = `${TASK}${String(next++).padStart(12, "0")}`;
    const claim = async (attempt: number, executor = "codex") => {
      const token = `web-search-test-token-${id}-${attempt}`;
      await sql`insert into agent_tasks (id, kind, executor, status, dedupe_key, payload, attempt_count, max_attempts, claimed_by, claim_token_hash, lease_expires_at, started_at)
        values (${id}, 'search', ${executor}, 'running', ${`web-search-test:${id}`}, ${sql.json(payload as postgres.JSONValue)}, ${attempt}, 3, 'synthetic-worker', ${contract.sha256OpaqueToken(token)}, now() + interval '10 minutes', now())
        on conflict (id) do update set status = 'running', executor = excluded.executor, attempt_count = excluded.attempt_count, claimed_by = excluded.claimed_by, claim_token_hash = excluded.claim_token_hash, lease_expires_at = excluded.lease_expires_at, started_at = excluded.started_at`;
      return { workerId: "synthetic-worker", claimToken: token };
    };
    let attempt = 1;
    let grant = await claim(attempt);
    const inTask = <T>(run: Parameters<typeof capabilities.withTask<T>>[2]) => capabilities.withTask({ task_id: id, attempt }, { token: grant.claimToken }, run);
    let plan = 1;
    const update = (input: Update) => web.updateWebSearch(id, grant, web.webSearchUpdateSchema.parse({ event: "progress", ...input, searches: input.searches?.map((call) => ({ plan, ...call })) }));
    return {
      id, update,
      start: async (input: Update = {}) => {
        const { watchlist_waits, ...reply } = { watchlist_waits: undefined, ...await update({ event: "start", time_limit_seconds: 1_200, ...input }) };
        if ("plan" in reply) plan = reply.plan;
        return watchlist_waits ? { ...reply, watchlist_waits } : reply;
      },
      again: async (executor?: string) => { attempt += 1; grant = await claim(attempt, executor); },
      expire: (when: string) => sql`update agent_tasks set lease_expires_at = clock_timestamp() + ${when}::interval where id = ${id}`,
      plan: async () => (await inTask(async (task, tx) => {
        const current = await web.webSearchTaskContext(task, await settings.loadEffectiveSearchPolicy(tx), tx);
        plan = current?.plan ?? plan;
        return current;
      }) as { plan: number; searches: Array<{ search_id: string; role: string; work: unknown; missed_last_time?: boolean }>; searches_left: number; waiting_for_the_next_search: number; skipped?: string; stop?: string }),
      record: (search_id: string, query: string, vacancies: Vacancy[] = [], outcome?: "blocked") => inTask((task, tx) => web.recordWebSearch(task, { search_id, query, outcome: outcome ?? (vacancies.length ? "results" : "no_results"), vacancies }, tx)),
      /** A job this search saved, as save_job leaves it behind. */
      save: async (company: string, title: string, location: string | null = null) => {
        const slug = `${company}-${title}`.toLowerCase().replaceAll(" ", "-");
        const link = `https://careers.web-search-test.example/${slug}`;
        const [employer] = await sql`insert into companies (name, slug) values (${`${company} (web search test)`}, ${`web-search-test-${slug}`}) returning id`;
        const [{ id: jobId }] = await sql`insert into jobs (company_id, title, location, status, url, source, dedupe_key) values (${employer.id}, ${title}, ${location}, 'sourced', ${link}, 'Employer website', ${`web-search-test:${slug}`}) returning id`;
        await sql`insert into activity_log (actor, type, job_id, message, payload) values ('assistant', 'job_discovered', ${jobId}, 'Synthetic job.', ${sql.json({ task_id: id, search_task_id: id })})`;
        await inTask(async (task, tx) => (await import("../src/lib/watchlist-checks")).rememberSearchJob(tx, task, jobId));
        return { link, company, title, decision: "saved" as const, job_id: jobId as string };
      },
      /** Saves a vacancy as save_job does, once the server has read its page. */
      discover: async (link: string, company: string, title: string, location: string) => {
        const now = new Date().toISOString();
        const receipt = { receipt_id: randomUUID(), authority: "server_direct_fetch", task_id: id, attempt, initial_url: link, final_url: link, checked_at: now, http_status: 200, content_type: "text/html", body_sha256: "b".repeat(64), body_bytes: 10_000, expected_title: title, expected_company: company, static_html_vacancy_shaped: true, soft_closed: false, title_matched: true, company_matched: true, apply_signal: true, vacancy_section_signal_count: 3 };
        await inTask((task, tx) => capabilities.storePublicSourceReceipt(task, receipt as Parameters<typeof capabilities.storePublicSourceReceipt>[1], tx));
        return inTask(async (task, tx) => capabilities.saveDiscoveredJob(task, capabilities.publicDiscoveredJobSchema.parse({
          company, title, url: link, source: "Employer website", location, work_mode: "remote", description_md: "Complete synthetic vacancy", fit_score: 95, fit_analysis_md: "Synthetic fit rationale",
          policy_hash: (await settings.loadEffectiveSearchPolicy(tx)).policyHash,
          policy_evidence: { location_eligible: true, language_eligible: true, role_eligible: true, exclusions_clear: true, explanation: "Synthetic policy eligibility explanation" },
          source_verification: { server_receipt_id: receipt.receipt_id, retrieval_method: "direct_live_fetch", checked_at: now, direct_employer_url: link, http_status: 200, direct_employer: true, full_vacancy_page: true, vacancy_open: true, closing_date: null, evidence_summary: "Full employer vacancy remains open for applications" },
        }), tx));
      },
      complete: (result: Record<string, unknown> = {}, last?: Record<string, unknown>) => tasks.completeAgentTask(id, grant, { summary: "Synthetic search finished.", ...result }, undefined, undefined, last && web.webSearchUpdateSchema.parse({ event: "stop", ...last })),
      fail: (retryable = false, last?: Record<string, unknown>, error = "Synthetic failure.") => tasks.failAgentTask(id, grant, error, { retryable, webSearch: last && web.webSearchUpdateSchema.parse({ event: "stop", ...last }) }),
      wait: (message = "Synthetic question.", last?: Record<string, unknown>) => tasks.waitAgentTaskForUser(id, grant, { message }, undefined, undefined, { webSearch: last && web.webSearchUpdateSchema.parse({ event: "stop", ...last }) }),
      report: async () => (await sql`select report from web_search_runs where task_id = ${id}`)[0]?.report as WebSearchReport | null | undefined,
    };
  }

  const skip = (name: string, reason: Vacancy["reason"] = "location"): Vacancy => ({ link: `https://careers.web-search-test.example/${name}`, company: `Company ${name}`, title: "Synthetic role", decision: "skipped", reason });
  /** The gaps of a search checked since, by the search that did, read for that search alone. */
  const later = async (run: { id: string }) => {
    const found = (await web.getWebSearchReports((await import("../src/db")).getDb(), [run.id])).get(run.id)!.later;
    for (const { taskId, askedAt } of found?.values() ?? []) expect((await sql`select created_at from agent_tasks where id = ${taskId}`)[0].created_at).toEqual(askedAt);
    return found && Object.fromEntries([...found].map(([place, { taskId, older }]) => [place, older ? `older ${taskId}` : taskId]));
  };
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
    expect(await run.start()).toEqual({ state: "planned", plan: 1, searches: 4, searches_left: 12 });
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
    expect(await run.report()).toMatchObject({ known: true, searches: 4, reason: null, vacancies: { distinct: 3, opened: 2, new: 1, known: 0, skipped: { closed: 1, location: 1 }, openedSkipped: 1 } });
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
      expect(await run.update({ searches: [{ n: 1, query: "replayed words" }] })).toMatchObject({ searches_left: 11 });
      expect(await run.record(searches[0].search_id, "replayed words", [skip("one")])).toMatchObject({ confirmed: true });
    }
    // A confirmed search is not replaced by one nobody saw, and one live search counts for one pair.
    expect(await run.record(searches[0].search_id, "other words", [skip("two")])).toMatchObject({ outcome: "already_recorded", confirmed: true });
    expect(await run.record(searches[1].search_id, "Replayed words!", [skip("three")])).toMatchObject({ outcome: "recorded", confirmed: false, note: expect.stringContaining("one role and place only") });
    // Neither a conflicting report nor a second record of the same words undoes what is confirmed.
    await run.update({ searches: [{ n: 1, query: "quite other words" }] });
    expect(await run.record(searches[0].search_id, "replayed words")).toMatchObject({ outcome: "already_recorded", confirmed: true });
    await run.complete();
    expect(await run.report()).toMatchObject({ searches: 1, vacancies: { distinct: 1, skipped: { location: 1 } } });
    expect(states(await run.report())).toEqual(["checked", "unconfirmed"]);
  });

  it("ends as partly done when the proof is missing, whatever the assistant claims", async () => {
    await prefer(["Unproven Role"]);
    const run = await search();
    await run.start();
    const { searches } = await run.plan();
    expect(await run.record(searches[0].search_id, "never searched", [skip("claimed")])).toMatchObject({ confirmed: false, note: expect.stringContaining("not reported") });
    await run.update({ searches: [{ n: 1, query: "", failed: true }] });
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
    // A job this search did save cannot stand for a vacancy it does not belong to; naming the page it came from settles it.
    const job = await run.save("Fabrikam", "Checked Role");
    await expect(run.record(search_id, "words", [{ ...skip("x"), decision: "saved", job_id: job.job_id }])).rejects.toThrow(/belongs to another vacancy/);
    expect(await run.record(search_id, "words", [{ ...skip("x"), decision: "saved", job_id: job.job_id, opened_link: job.link }])).toMatchObject({ outcome: "recorded" });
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
    // The page limit an operator sets is for each attempt, so its five are whole again; the search as a whole stays at 12.
    expect(await run.start({ max_searches: 5 })).toMatchObject({ state: "planned", searches_left: 5 });
    await run.fail(true);
    await run.again();
    expect(await run.start({ max_searches: 50 })).toMatchObject({ state: "planned", searches_left: 10 });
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

  it("says which gaps a later search checked, by role, place, work modes and area", async () => {
    const wide = { ...LONDON, radiusKm: 60 };
    await prefer(["Later Role"], { remote: false, workModes: ["hybrid"], locations: [LONDON] });
    const gap = await search();
    await gap.start();
    await gap.complete({ stopped: "time_limit" });
    expect(await later(gap)).toBeNull();
    // The same role and city, but on-site only, then in a smaller area: neither covers what was missed.
    for (const changes of [{ workModes: ["onsite"], locations: [LONDON] }, { workModes: ["hybrid"], locations: [{ ...LONDON, radiusKm: 10 }] }]) {
      await prefer(["Later Role"], { remote: false, ...changes });
      const other = await search();
      await other.start();
      await runAll(other);
      await other.complete();
      expect(states(await other.report())).toEqual(["checked"]);
      expect(await later(gap)).toEqual({});
    }
    await prefer(["later role"], { remote: false, workModes: ["onsite", "hybrid"], locations: [wide] });
    const cover = await search();
    await cover.start();
    await runAll(cover);
    // Not before that search has ended.
    expect(await later(gap)).toEqual({});
    await cover.complete();
    expect(await later(gap)).toEqual({ 0: cover.id });
    expect(await later(cover)).toBeNull();
    // A search after that one checks it once more: the first to do so is named.
    const again = await search();
    await again.start();
    await runAll(again);
    await again.complete();
    expect(await later(gap)).toEqual({ 0: cover.id });
  });

  it("names for each gap the later search that checked it", async () => {
    await prefer(["Added Role A", "Added Role B"], { remote: false });
    const gap = await search();
    await gap.start();
    await gap.complete({ stopped: "time_limit" });
    const found: Record<string, string> = {};
    for (const [place, words] of ["first", "second"].entries()) {
      const run = await search();
      await run.start({ max_searches: 1 });
      const [pair] = (await run.plan()).searches;
      await run.update({ searches: [{ n: 1, query: words }] });
      await run.record(pair.search_id, words, [skip(words)]);
      await run.complete({ stopped: "search_limit" });
      expect(states(await run.report())?.filter((state) => state === "checked")).toHaveLength(1);
      found[place] = run.id;
      expect(await later(gap)).toEqual(found);
    }
  });

  it("does not count what an older search had checked before as checked later when it is tried again", async () => {
    await prefer(["Retried Later"]);
    const older = await search();
    await older.start();
    const [hybrid, remote] = (await older.plan()).searches;
    await older.update({ searches: [{ n: 1, query: "one" }] });
    await older.record(hybrid.search_id, "one", [skip("a")]);
    await older.fail();
    const gap = await search();
    await gap.start();
    expect((await gap.plan()).searches.map(({ work }) => work)).toEqual(["remote", ["hybrid"]]);
    await gap.complete({ stopped: "time_limit" });
    expect([await later(older), await later(gap)]).toEqual([{}, null]);
    await older.again();
    await older.start();
    await older.update({ searches: [{ n: 1, query: "two" }] });
    await older.record(remote.search_id, "two", [skip("b")]);
    await older.complete();
    expect(states(await older.report())).toEqual(["checked", "checked"]);
    // The hybrid search was from before; only the remote one came after.
    expect([await later(older), await later(gap)]).toEqual([null, { 0: `older ${older.id}` }]);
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
    await late.start();
    const [first] = (await late.plan()).searches;
    // Inside the minute kept free to finish.
    await sql`update web_search_runs set deadline_at = now() + interval '59 seconds' where task_id = ${late.id}`;
    await late.update({ searches: [{ n: 1, query: "late" }] });
    expect(await late.record(first.search_id, "late")).toMatchObject({ stop: "time_limit", next_search: null, seconds_left: 0 });
    await late.complete();
    expect(await late.report()).toMatchObject({ reason: "time_limit" });

    const full = await search();
    await full.start({ max_postings: 1 });
    const [pair] = (await full.plan()).searches;
    await full.update({ searches: [{ n: 1, query: "full" }], pages: ["https://careers.web-search-test.example/opened"], opened_postings: 1 });
    expect(await full.record(pair.search_id, "full")).toMatchObject({ stop: "posting_limit", postings_left: 0 });
    await full.fail();
  });

  it("hands out no search once a limit is used up, and takes the limit of each attempt as it is", async () => {
    await prefer(["Spent Role A", "Spent Role B"]);
    for (const [limits, stop] of [[{ time_limit_seconds: 60 }, "time_limit"], [{ max_searches: 0 }, "search_limit"], [{ max_postings: 0 }, "posting_limit"]] as const) {
      const run = await search();
      expect(await run.start(limits)).toMatchObject({ state: "planned", searches: 4, stop });
      expect(await run.plan()).toMatchObject({ searches: [], stop, waiting_for_the_next_search: 4 });
      await run.complete();
      expect(await run.report()).toMatchObject({ searches: 0, reason: stop });
    }
    // Another attempt has its own page limit, so more pairs come into reach.
    const run = await search();
    await run.start({ max_searches: 1 });
    expect((await run.plan()).searches).toHaveLength(1);
    await runAll(run);
    await run.fail(true);
    await run.again();
    expect(await run.start({ max_searches: 3 })).toMatchObject({ searches_left: 3 });
    expect(await run.plan()).toMatchObject({ searches: [{}, {}, {}], waiting_for_the_next_search: 0 });
    await runAll(run);
    await run.complete();
    expect(await run.report()).toMatchObject({ limit: 4, searches: 4, reason: null });
  });

  it("does not give a blocked search back when it is tried again, with the same words or others", async () => {
    await prefer(["Refused Role A", "Refused Role B"]);
    for (const again of ["refused", "second try"]) {
      const run = await search();
      await run.start({ max_searches: 2 });
      const [pair, other] = (await run.plan()).searches;
      await run.update({ searches: [{ n: 1, query: "", failed: true }] });
      expect(await run.record(pair.search_id, "refused", [], "blocked")).toMatchObject({ confirmed: true, searches_left: 1 });
      expect(await run.record(pair.search_id, "refused", [], "blocked")).toMatchObject({ outcome: "already_recorded", searches_left: 1 });
      await run.update({ searches: [{ n: 2, query: again }] });
      expect(await run.record(pair.search_id, again, [skip("later")])).toMatchObject({ confirmed: true, searches_left: 0, stop: "search_limit", next_search: null });
      // The one failure is spent: it cannot stand for another blocked search.
      expect(await run.record(other.search_id, "never searched", [], "blocked")).toMatchObject({ confirmed: false });
      await run.complete();
      expect(await run.report()).toMatchObject({ searches: 2, reason: "search_limit" });
    }
    // Also when both reports arrive after the blocked record was replaced.
    const late = await search();
    await late.start({ max_searches: 2 });
    const [retried] = (await late.plan()).searches;
    await late.record(retried.search_id, "refused", [], "blocked");
    await late.record(retried.search_id, "refused", [skip("later")]);
    await late.update({ searches: [{ n: 1, query: "", failed: true }, { n: 2, query: "refused" }] });
    expect(await late.record(retried.search_id, "refused", [skip("later")])).toMatchObject({ confirmed: true, searches_left: 0, stop: "search_limit", next_search: null });
    await late.complete();
    expect(await late.report()).toMatchObject({ searches: 2, reason: "search_limit" });
    // The next attempt pays for its own.
    const run = await search();
    await run.start();
    const [pair] = (await run.plan()).searches;
    await run.update({ searches: [{ n: 1, query: "refused", failed: true }] });
    await run.record(pair.search_id, "refused", [], "blocked");
    await run.fail(true);
    await run.again();
    expect(await run.start()).toMatchObject({ searches_left: 11 });
    await run.update({ searches: [{ n: 1, query: "", failed: true }] });
    expect(await run.record(pair.search_id, "refused", [], "blocked")).toMatchObject({ outcome: "recorded", confirmed: true, searches_left: 10 });
    await run.fail();
  });

  it("confirms a pair only from the attempt that recorded it", async () => {
    await prefer(["Later Role"]);
    const run = await search();
    await run.start();
    const { searches } = await run.plan();
    await run.record(searches[0].search_id, "claimed early");
    await run.fail(true);
    await run.again();
    await run.start();
    await run.update({ searches: [{ n: 1, query: "claimed early" }, { n: 2, query: "", failed: true }] });
    await run.record(searches[0].search_id, "claimed early", [], "blocked");
    await run.complete();
    expect(states(await run.report())).toEqual(["blocked", "untried"]);
  });

  it("does not let an old plan's search prove a new target", async () => {
    await prefer(["Dropped Role"]);
    const run = await search();
    await run.start();
    await run.update({ searches: [{ n: 1, query: "dropped words" }] });
    await prefer(["Added Role"]);
    const [pair] = (await run.plan()).searches;
    expect(await run.record(pair.search_id, "dropped words", [skip("dropped")])).toMatchObject({ confirmed: false });
    await run.complete();
    expect(await run.report()).toMatchObject({ searches: 1, vacancies: { distinct: 0 } });
    expect(states(await run.report())).toEqual(["unconfirmed", "untried"]);
  });

  it("does not let a search or a failure from before the change prove a new target when its report arrives late", async () => {
    await prefer(["Early Role"]);
    const run = await search();
    await run.start();
    await prefer(["Late Role"]);
    const [first, second] = (await run.plan()).searches;
    await run.record(first.search_id, "late words", [skip("late")]);
    await run.record(second.search_id, "late block", [], "blocked");
    await run.update({ searches: [{ n: 1, query: "late words", plan: 1 }, { n: 2, query: "", failed: true, plan: 1 }] });
    expect(await run.record(first.search_id, "late words", [skip("late")])).toMatchObject({ confirmed: false });
    // One that began after the change does.
    await run.update({ searches: [{ n: 3, query: "late words" }] });
    expect(await run.record(first.search_id, "late words", [skip("late")])).toMatchObject({ confirmed: true, searches_left: 8 });
    await run.complete();
    expect(states(await run.report())).toEqual(["checked", "unconfirmed"]);
    expect(await run.report()).toMatchObject({ searches: 3 });
    // Preferences that were changed and changed back give a new plan too.
    const back = await search();
    await back.start();
    await prefer(["Early Role"]);
    await back.plan();
    await prefer(["Late Role"]);
    const again = await back.plan();
    expect(again.plan).toBe(3);
    await back.record(again.searches[0].search_id, "first round", [skip("round")]);
    await back.update({ searches: [{ n: 1, query: "first round", plan: 1 }] });
    await back.complete();
    expect(states(await back.report())).toEqual(["unconfirmed", "untried"]);
  });

  it("settles nothing for an attempt whose lease ran out while it waited", async () => {
    await prefer(["Expired Role A"]);
    const run = await search();
    await run.start();
    await runAll(run);
    const kept = async () => (await sql`select r.report, r.policy_hash, array_agg(p.role || p.outcome order by p.run_order) pairs from web_search_runs r join web_search_pairs p on p.task_id = r.task_id where r.task_id = ${run.id} group by r.task_id`)[0];
    const before = await kept();
    await prefer(["Expired Role B"]);
    for (const late of [() => run.plan(), () => run.fail(), () => run.wait("Synthetic question.", { total_searches: 9 })]) {
      // Held by someone else until the lease has run out.
      let release = () => {};
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const holding = sql.begin(async (tx) => {
        await tx`select 1 from web_search_runs where task_id = ${run.id} for update`;
        await waiting;
      });
      await run.expire("400 milliseconds");
      const outcome = expect(late()).rejects.toThrow(/invalid or expired/);
      await new Promise((resolve) => setTimeout(resolve, 700));
      release();
      await Promise.all([holding, outcome]);
      expect(await kept()).toEqual(before);
    }
    await tasks.cancelAgentTask(run.id);
  });

  it("holds no task for an attempt whose lease ran out while its last write waited", async () => {
    await prefer(["Held Role"]);
    const run = await search();
    await run.start();
    // The notification settings are written after everything the web part writes.
    let release = () => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const holding = sql.begin(async (tx) => {
      await tx`lock table events_outbox in access exclusive mode`;
      await waiting;
    });
    await run.expire("400 milliseconds");
    const outcome = expect(run.wait()).rejects.toThrow(/invalid or expired/);
    await new Promise((resolve) => setTimeout(resolve, 700));
    release();
    await Promise.all([holding, outcome]);
    expect((await sql`select status from agent_tasks where id = ${run.id}`)[0].status).toBe("running");
    await tasks.cancelAgentTask(run.id);
  });

  it("gives an attempt that asks again the same limits and deadline", async () => {
    await prefer(["Asked Again Role"]);
    const run = await search();
    const limits = async () => (await sql`select search_limit, posting_limit, deadline_at, stop_reason, plan from web_search_runs where task_id = ${run.id}`)[0];
    const first = await run.start({ max_searches: 3, max_postings: 20 });
    const kept = await limits();
    await run.update({ searches: [{ n: 1, query: "one" }] });
    expect(await run.start({ max_searches: 9, max_postings: 90, time_limit_seconds: 9_000 })).toEqual({ ...first, searches_left: 2 });
    expect(await limits()).toEqual(kept);
    await run.fail();
  });

  it("has nothing left for a new attempt once an earlier one checked every pair", async () => {
    await prefer(["Finished Role"]);
    const run = await search();
    await run.start();
    await runAll(run);
    await run.fail(true);
    await run.again();
    expect(await run.start()).toMatchObject({ state: "planned", searches: 2, searches_left: 10, stop: "plan_finished" });
    expect(await run.plan()).toMatchObject({ searches: [], stop: "plan_finished", waiting_for_the_next_search: 0 });
    await run.complete();
    expect(await run.report()).toMatchObject({ searches: 2, reason: null });
  });

  it("tells York from New York", async () => {
    await prefer(["Two Yorks Role"], { locations: [{ city: "York", country: "GB", radiusKm: 40 }, { city: "New York", country: "US", radiusKm: 40 }], remote: false });
    const run = await search();
    await run.start();
    const [york, newYork] = (await run.plan()).searches;
    const job = { ...await run.save("Adatum", "Two Yorks Role", "New York, US"), company: "Adatum (web search test)", link: "https://jobs.web-search-test.example/two-yorks" };
    await expect(run.record(york.search_id, "in york", [{ ...job, place: "York, GB" }])).rejects.toThrow(/belongs to another vacancy/);
    expect(await run.record(newYork.search_id, "in new york", [{ ...job, place: "New York" }])).toMatchObject({ outcome: "recorded" });
    await run.fail();
  });

  it("does not let a job in one of the cities stand for a vacancy in another", async () => {
    await prefer(["Two City Role"], { locations: [LONDON, { city: "Leeds", country: "GB", radiusKm: 40 }], remote: false });
    const run = await search();
    await run.start();
    const [london, leeds] = (await run.plan()).searches;
    const job = { ...await run.save("Litware", "Two City Role", "London, UK"), company: "Litware (web search test)", link: "https://jobs.web-search-test.example/copy" };
    await run.update({ searches: [{ n: 1, query: "in london" }, { n: 2, query: "in leeds" }] });
    await run.record(london.search_id, "in london", [{ ...job, place: "Greater London" }]);
    await expect(run.record(leeds.search_id, "in leeds", [{ ...job, place: "Leeds, England" }])).rejects.toThrow(/belongs to another vacancy/);
    await run.record(leeds.search_id, "in leeds", [{ ...job, link: `${job.link}-in-leeds`, job_id: undefined, place: "Leeds, England", decision: "skipped", reason: "unverified" }]);
    await run.complete();
    expect(await run.report()).toMatchObject({ vacancies: { distinct: 2, new: 1, skipped: { unverified: 1 } } });
  });

  it("says when the last attempt's assistant did not report its searches, and not when only an earlier one did", async () => {
    await prefer(["Unreadable Role"]);
    const run = await search();
    await run.start();
    const { searches } = await run.plan();
    await run.update({ searches: [{ n: 1, query: "readable" }] });
    await run.record(searches[0].search_id, "readable");
    await run.fail(true);
    await run.again();
    await run.start();
    await run.fail(true, { unreadable: true });
    expect((await sql`select evidence->'unreadable' as attempt from web_search_runs where task_id = ${run.id}`)[0].attempt).toBe(2);
    await run.again();
    await run.start();
    await run.fail(false, { unreadable: true });
    expect(await run.report()).toMatchObject({ reason: "unreported" });
    const other = await search();
    await other.start();
    await other.fail(true, { unreadable: true });
    await other.again();
    await other.start();
    await other.fail();
    expect(await other.report()).toMatchObject({ reason: "stopped_early" });
  });

  it("knows a saved job by its page, whatever tracking parts either address has", async () => {
    await prefer(["Tracked Role"]);
    const run = await search();
    await run.start();
    const [pair, other] = (await run.plan()).searches;
    const clean = (await run.save("Relecloud", "Tracked Role")).link;
    const tagged = `${(await run.save("Relecloud", "Tagged Role")).link}/?utm_campaign=x`;
    await sql`update jobs set url = ${tagged} where url = ${tagged.replace("/?utm_campaign=x", "")}`;
    // Known before this search.
    await sql`delete from activity_log where payload->>'task_id' = ${run.id}`;
    await run.update({ searches: [{ n: 1, query: "tracked" }, { n: 2, query: "tagged" }] });
    await run.record(pair.search_id, "tracked", [{ ...skip("x"), link: `${clean.replace("careers.", "CAREERS.")}?utm_source=board` }, { ...skip("y"), link: `${clean}?id=7` }]);
    await run.record(other.search_id, "tagged", [{ ...skip("z"), link: tagged.replace("/?utm_campaign=x", "") }]);
    await run.complete();
    expect(await run.report()).toMatchObject({ vacancies: { distinct: 3, known: 2, skipped: { location: 1 } } });
  });

  it("saves one posting once, whatever certain tracking parts its link has and however its place is written", async () => {
    await prefer(["Posted Role"]);
    const run = await search();
    await run.start();
    const link = "https://careers.web-search-test.example/posted/100";
    const company = "Web Search Test Fourth Coffee";
    const first = await run.discover(link, company, "Posted Role", "London");
    expect(first.outcome).toBe("created");
    expect(await run.discover(`${link}/?utm_source=board#apply`, `${company} Ltd`, "Posted role", "Greater London, United Kingdom")).toEqual({ job_id: first.job_id, outcome: "already_known" });
    // Another title, or a page of its own at the same address, is another job.
    const others = [
      await run.discover(`${link}?ref=2`, company, "Other Posted Role", "London"),
      await run.discover(`${link}?posting=2`, company, "Posted Role", "Leeds"),
      await run.discover(`${link}#/vacancy/3`, company, "Posted Role", "York"),
    ];
    expect(others.map((saved) => saved.outcome)).toEqual(["created", "created", "created"]);
    expect(new Set([first, ...others].map((saved) => saved.job_id)).size).toBe(4);
    await run.fail();
  });

  it("saves the same job in another city as one of its own, also when only a part that may be a tracking part tells their links apart", async () => {
    await prefer(["Placed Role"], { locations: [LONDON, { city: "York", country: "GB", radiusKm: 40 }, { city: "New York", country: "US", radiusKm: 40 }] });
    const run = await search();
    await run.start();
    const at = (ref: string, place: string) => run.discover(`https://careers.web-search-test.example/placed?ref=${ref}`, "Web Search Test Contoso", "Placed Role", place);
    const london = await at("101", "London, UK");
    expect(await at("board", "London")).toEqual({ job_id: london.job_id, outcome: "already_known" });
    // Leeds is none of the places searched, York and New York are two of them.
    const others = [await at("102", "Leeds, UK"), await at("103", "New York, US"), await at("104", "York, UK"), await at("105", "Hybrid - Bradford"), await at("106", "Hybrid - Reading"), await at("107", "Hybrid - Saint-Denis"), await at("108", "Hybrid - Saint-Ouen")];
    expect(new Set(others.map((saved) => saved.outcome))).toEqual(new Set(["created"]));
    expect(await at("feed", "Leeds")).toEqual({ job_id: others[0].job_id, outcome: "already_known" });
    await run.fail();
  });

  it("does not give a search without words back to a retry", async () => {
    await prefer(["Wordless Role"]);
    const run = await search();
    await run.start();
    await run.update({ searches: Array.from({ length: 7 }, (_, index) => ({ n: index + 1, query: "" })), total_searches: 7, unreadable: true });
    await run.fail(true);
    await run.again();
    expect(await run.start()).toMatchObject({ searches_left: 5 });
    await run.fail();
  });

  it("says which limit cut the plan short when the assistant only read about it, or saw it coming", async () => {
    await prefer(["Out Of Time Role"]);
    const read = await search();
    await read.start();
    await sql`update web_search_runs set deadline_at = now() + interval '55 seconds' where task_id = ${read.id}`;
    expect(await read.plan()).toMatchObject({ searches: [], stop: "time_limit" });
    await read.complete();
    expect(await read.report()).toMatchObject({ known: true, searches: 0, reason: "time_limit" });
    const silent = await search();
    await silent.start();
    await silent.plan();
    await sql`update web_search_runs set deadline_at = now() + interval '55 seconds' where task_id = ${silent.id}`;
    await silent.complete({}, { total_searches: 0 });
    expect(await silent.report()).toMatchObject({ known: true, reason: "time_limit" });
    // One that ends with time and searches left was not cut short by a limit, and the worker knows that it searched for nothing.
    const early = await search();
    await early.start();
    await early.complete({}, { total_searches: 0 });
    expect(await early.report()).toMatchObject({ known: true, searches: 0, reason: "stopped_early" });
  });

  it("tells the worker whether Watchlist work waits for an assistant when there is nothing left to search for", async () => {
    await prefer(["Waiting Role"]);
    waitingRoles = (await sql`update watchlist_roles set decision = 'not_fit' where decision = 'pending' returning id`).map((row) => row.id as string);
    const run = await search({ sources: ["public", "watchlist"] });
    expect(await run.update({ event: "start", time_limit_seconds: 1_200, max_searches: 0 })).toMatchObject({ stop: "search_limit", watchlist_waits: false });
    const [site] = await sql`insert into watchlist_items (label, url, kind, cadence) values ('Waiting', 'https://waiting.web-search-test.example/', 'company', 'daily') returning id`;
    await sql`insert into watchlist_roles (watchlist_item_id, external_id, title, url, first_seen_at, last_seen_at) values (${site.id}, 'waiting-1', 'Waiting Role', 'https://waiting.web-search-test.example/1', now(), now())`;
    expect(await run.update({ event: "start", time_limit_seconds: 1_200, max_searches: 0 })).toMatchObject({ stop: "search_limit", watchlist_waits: true });
    await run.fail();
    await prefer([]);
    const skipped = await search({ sources: ["public", "watchlist"] });
    expect(await skipped.update({ event: "start" })).toMatchObject({ state: "skipped", watchlist_waits: true });
    await skipped.fail();
  });

  it("shows what an interrupted search saved and opened", async () => {
    await prefer(["Interrupted Role"]);
    const run = await search();
    await run.start();
    const job = await run.save("Proseware", "Interrupted Role");
    await run.update({ searches: [{ n: 1, query: "cut short" }], pages: [job.link, "https://careers.web-search-test.example/undecided"], opened_postings: 2 });
    await run.fail();
    expect(await run.report()).toMatchObject({ known: true, searches: 1, vacancies: { distinct: 1, opened: 1, new: 1, undecided: 1 } });
    // Also when no report of the search itself arrived.
    const lost = await search();
    await lost.start();
    await lost.save("Proseware", "Lost Role");
    await lost.fail();
    expect(await lost.report()).toMatchObject({ known: true, searches: 0, vacancies: { new: 1 } });
    // Pages known only by the count in the last write, or named in one report of two.
    const counted = await search();
    await counted.start();
    await counted.fail(false, { total_searches: 1, opened_postings: 3 });
    expect(await counted.report()).toMatchObject({ known: true, searches: 1, vacancies: { opened: 0, undecided: 3 } });
    const partly = await search();
    await partly.start();
    const page = (name: string) => `https://careers.web-search-test.example/${name}`;
    const [pair] = (await partly.plan()).searches;
    for (let repeat = 0; repeat < 2; repeat += 1) await partly.update({ searches: [{ n: 1, query: "pages" }], pages: [page("a"), page("a?utm_source=x")], pages_before: 0, opened_postings: 2 });
    await partly.record(pair.search_id, "pages", [skip("a")]);
    await partly.complete({}, { total_searches: 1, opened_postings: 4 });
    expect(await partly.report()).toMatchObject({ vacancies: { distinct: 1, opened: 1, undecided: 2 } });
  });

  it("keeps no search words and no links in what is said about a search, however it ends", async () => {
    await prefer(["Quoted Role"]);
    const said = "Saved one role. I searched “SITE:careers.acme.example  quoted-role London”, see HTTPS://careers.acme.example/jobs/1 and careers.acme.example/jobs/2.";
    const kept = "Saved one role. I searched …, see and.";
    const searched = async () => {
      const run = await search();
      await run.start();
      const [pair] = (await run.plan()).searches;
      await run.update({ searches: [{ n: 1, query: "site:careers.acme.example quoted role london" }] });
      await run.record(pair.search_id, "words nobody saw");
      return run;
    };
    const done = await searched();
    const result = { summary: said, summaryMd: "I also tried words nobody saw.", public_web: { status: "failed", summary: said }, web_search_coverage: { complete: true, note: said } };
    const { task } = await done.complete(result);
    expect(task.result).toMatchObject({ summary: kept, summaryMd: "I also tried ….", public_web: { status: "failed", summary: kept }, web_search_coverage: { complete: false } });
    expect(JSON.stringify(task.result)).not.toMatch(/acme/i);
    expect((await done.complete(result)).replayed).toBe(true);
    await expect(done.complete({ ...result, summary: "Another answer." })).rejects.toThrow(/different result/);
    // Words that only the last write names are taken out of the answer, also when it is repeated, and prove nothing.
    const named = await searched();
    const last = { total_searches: 1, searches: [{ n: 2, query: "quoted at the end", plan: 1 }], pages: ["https://careers.acme.example/9"] };
    for (const replayed of [false, true]) expect((await named.complete({ summary: "Looked for quoted at the end." }, last)).replayed).toBe(replayed);
    expect((await sql`select result->>'summary' as summary from agent_tasks where id = ${named.id}`)[0].summary).toBe("Looked for ….");
    expect((await sql`select evidence::text as text from web_search_runs where task_id = ${named.id}`)[0].text).not.toContain("1:2");
    const failed = await searched();
    await failed.fail(false, undefined, said);
    const waiting = await searched();
    await waiting.wait(said);
    const rows = await sql`select last_error, checkpoint->>'message' as message from agent_tasks where id in (${failed.id}, ${waiting.id}) order by id`;
    expect(rows.map((row) => row.last_error ?? row.message)).toEqual([kept, kept]);
    const events = await sql`select payload::text as text from events_outbox where payload->>'task_id' in (${failed.id}, ${waiting.id}, ${done.id}) union all select payload::text from activity_log where payload->>'task_id' in (${failed.id}, ${waiting.id}, ${done.id})`;
    expect(events.map((row) => row.text).join(" ")).not.toMatch(/acme/i);
    await tasks.cancelAgentTask(waiting.id);
  });

  it("follows the plan only while the attempt's own worker does", async () => {
    await prefer(["Handed Over Role"]);
    const run = await search();
    await run.start();
    const [pair] = (await run.plan()).searches;
    await run.update({ searches: [{ n: 1, query: "first worker" }] });
    await run.record(pair.search_id, "first worker", [skip("kept")]);
    await run.fail(true);
    await run.again("api");
    expect(await run.plan()).toBeNull();
    await expect(run.record(pair.search_id, "first worker")).rejects.toThrow(/no web search plan/);
    await expect(run.update({ searches: [{ n: 1, query: "x" }] })).rejects.toThrow(/no web search plan/);
    // It searched in its own way, so its answer keeps its links and words.
    const own = { summary: "Read [the first worker](https://careers.web-search-test.example/kept) again." };
    const { task } = await run.complete(own);
    expect(task.result?.summary).toBe(own.summary);
    expect((await run.complete(own)).replayed).toBe(true);
    expect(task.result).not.toHaveProperty("web_search_coverage");
    expect(await run.report()).toBeNull();
    // What the first worker confirmed still decides what the next search starts with.
    const next = await search();
    await next.start();
    expect((await next.plan()).searches.map(({ work, missed_last_time }) => [work === "remote", missed_last_time ?? false])).toEqual([[true, true], [false, false]]);
    await next.fail();
    // An attempt that broke off without taking up the plan leaves what was confirmed before it.
    const lost = await search();
    await lost.start();
    await runAll(lost);
    await lost.fail(true);
    await lost.again();
    await lost.fail();
    expect(states(await lost.report())).toEqual(["checked", "checked"]);
  });

  it("gets to every pair in the end, however few searches each run has", async () => {
    await prefer(Array.from({ length: 16 }, (_, index) => `Endless Role ${index + 1}`));
    const order: string[] = [];
    for (let day = 0; day < 34; day += 1) {
      const run = await search();
      await run.start({ max_searches: 1 });
      const [pair] = (await run.plan()).searches;
      order.push(`${pair.role} ${pair.work}`);
      await runAll(run);
      await run.complete();
    }
    expect(new Set(order.slice(0, 32)).size).toBe(32);
    expect(order.slice(32)).toEqual(order.slice(0, 2));
  }, 60_000);

  it("counts a vacancy as new when it was saved after it was recorded as skipped", async () => {
    await prefer(["Second Thought Role"]);
    const run = await search();
    await run.start();
    const [pair] = (await run.plan()).searches;
    const link = "https://careers.web-search-test.example/tailspin-second-thought-role";
    await run.update({ searches: [{ n: 1, query: "second thought" }] });
    await run.record(pair.search_id, "second thought", [{ link, company: "Tailspin", title: "Second Thought Role", decision: "skipped", reason: "fit" }]);
    expect((await run.save("Tailspin", "Second Thought Role")).link).toBe(link);
    await run.fail();
    expect(await run.report()).toMatchObject({ vacancies: { distinct: 1, new: 1, skipped: {} } });
  });

  it("reports the searches the worker counted, also when their report never arrived", async () => {
    await prefer(["Undelivered Role"]);
    const run = await search();
    await run.start();
    await runAll(run);
    await run.complete({}, { total_searches: 14, stopped: "search_limit" });
    expect(await run.report()).toMatchObject({ limit: 12, searches: 14, reason: null });
    const failed = await search();
    await failed.start();
    await failed.fail(false, { total_searches: 2 });
    expect(await failed.report()).toMatchObject({ searches: 2, known: true, reason: "stopped_early" });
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
    expect(await run.report()).toMatchObject({ watchlistNew: 1, vacancies: { distinct: 1, new: 0, known: 1 } });
  });

  it("keeps no report for a search that follows no plan, and explains one with nothing to plan", async () => {
    await prefer(["Plain Role"]);
    const plain = await search();
    expect(await plain.plan()).toBeNull();
    // What a worker without a plan claims to have covered is not kept, and sending it again changes nothing.
    const claimed = { summary: "Read https://careers.web-search-test.example/ as before.", web_search_coverage: { planned: 4, checked: 4, complete: true } };
    const { task: unplanned } = await plain.complete(claimed);
    expect(unplanned.result).not.toHaveProperty("web_search_coverage");
    expect(unplanned.result?.summary).toBe(claimed.summary);
    expect((await plain.complete(claimed)).replayed).toBe(true);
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
