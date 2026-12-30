import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyExpiredTask,
  getDueScheduleOccurrence,
  isFreshTerminalLinkedInDecision,
  isSupersededAgentTaskCheckpoint,
  mergeWorkerCheckpoint,
  resultsMatch,
  searchScopeKey,
  sha256OpaqueToken,
  stableJsonHash,
} from "../src/lib/agent-task-contract";
import type { SearchSchedule } from "../src/lib/settings";
import { assertSearchSourcesConfigured, getAgentExecutionSettings, isPartialSearchResult, legacyRequestTask, updateAgentExecutionSettings, type AgentTaskTransaction } from "../src/lib/agent-tasks";
import { SearchRefusedError, assertSearchExecutorSources } from "../src/lib/executor-options";
import {
  LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS,
  LINKEDIN_DAILY_LOOKBACK_SECONDS,
  LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP,
  linkedinScanPageSchema,
  linkedinScanPlanHash,
  linkedinScanPlanSchema,
  linkedinScanStopSchema,
} from "../src/lib/linkedin-scan-contract";

const daily: SearchSchedule = { enabled: true, frequency: "daily", time: "09:00", days: [], maxJobs: 15 };

describe("agent task contract", () => {
  it("allows question-only execution settings while refusing source-less searches", async () => {
    const current = {
      id: "owner", searchExecutor: "unassigned", evaluationExecutor: "unassigned", searchSources: [],
      maxPages: 10, maxDetailFetches: 30, maxDurationSeconds: 1200, updatedAt: new Date(0),
    } as const;
    let inserted: Record<string, unknown> | undefined;
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [current] }) }) }),
      insert: () => ({ values: (value: Record<string, unknown>) => {
        inserted = value;
        return { onConflictDoUpdate: () => ({ returning: async () => [value] }) };
      } }),
    } as unknown as AgentTaskTransaction;
    await expect(updateAgentExecutionSettings({ searchExecutor: "api", searchSources: [] }, tx)).resolves.toMatchObject({ searchExecutor: "api", searchSources: [] });
    expect(inserted).toMatchObject({ searchExecutor: "api", searchSources: [] });
    expect(() => assertSearchSourcesConfigured([])).toThrow(/at least one search source/i);
    // Search now shows these refusals word for word, so each must be recognisable as one.
    expect(() => assertSearchSourcesConfigured([])).toThrow(SearchRefusedError);
    expect(() => assertSearchExecutorSources("api", ["linkedin"])).toThrow(SearchRefusedError);
    expect(() => assertSearchSourcesConfigured(["public"])).not.toThrow();
    // The direct model API cannot read sites or record Watchlist decisions.
    expect(() => assertSearchExecutorSources("api", ["public", "watchlist"])).toThrow(/cannot check Watchlist sites/);
    expect(() => assertSearchExecutorSources("codex", ["watchlist"])).not.toThrow();
    expect(() => assertSearchExecutorSources("api", ["public"])).not.toThrow();
    // Nor can it open LinkedIn, alone or beside public search; Setup and queueing refuse that too.
    expect(() => assertSearchExecutorSources("api", ["linkedin"])).toThrow(/cannot read LinkedIn/);
    expect(() => assertSearchExecutorSources("api", ["public", "linkedin"])).toThrow(/cannot read LinkedIn/);
    expect(() => assertSearchExecutorSources("api", ["linkedin", "watchlist", "public"])).toThrow(/cannot check Watchlist sites/);
    expect(() => assertSearchExecutorSources("api", ["public", "something-new"])).toThrow(/public search only/);
    for (const executor of ["codex", "hermes", "unassigned"]) expect(() => assertSearchExecutorSources(executor, ["linkedin", "watchlist", "public"]), executor).not.toThrow();
    // Saving Setup with no source chosen yet stays allowed; queueing a search is what needs one.
    expect(() => assertSearchExecutorSources("api", [])).not.toThrow();
  });

  it("classifies explicit and server-derived partial search results", () => {
    expect(isPartialSearchResult({ status: "partial" })).toBe(true);
    expect(isPartialSearchResult({ linkedin_coverage: { complete: false } })).toBe(true);
    expect(isPartialSearchResult({ status: "complete", linkedin_coverage: { complete: true } })).toBe(false);
    expect(isPartialSearchResult(undefined)).toBe(false);
  });

  it("requeues an expired lease only while another bounded attempt remains", () => {
    expect(classifyExpiredTask(1, 3)).toBe("requeue");
    expect(classifyExpiredTask(2, 3)).toBe("requeue");
    expect(classifyExpiredTask(3, 3)).toBe("fail");
  });

  it("accepts an identical completion replay regardless of object key order", () => {
    const first = { summaryMd: "Collected 12 roles", counts: { pending: 4, accepted: 8 } };
    const replay = { counts: { accepted: 8, pending: 4 }, summaryMd: "Collected 12 roles" };
    expect(resultsMatch(first, replay)).toBe(true);
    expect(resultsMatch(first, { ...replay, summaryMd: "Collected 13 roles" })).toBe(false);
    expect(stableJsonHash(first)).toHaveLength(64);
  });

  it("preserves server checkpoint state while merging worker progress", () => {
    expect(mergeWorkerCheckpoint(
      { page: 1, _server: { scopedJobIds: ["job-1"], evaluationDecisionHash: "abc" } },
      { page: 2, note: "continued", _server: { scopedJobIds: ["forged"] } },
    )).toEqual({ page: 2, note: "continued", _server: { scopedJobIds: ["job-1"], evaluationDecisionHash: "abc" } });
  });

  it("recognizes only an exact supersede recovery receipt for the same task", () => {
    const taskId = "686c3a29-586d-4722-a15f-6ff7a503dad5";
    const receipt = { taskId, session: { id: "7052e562-e0d0-4682-b623-a6dc4f52cb29", status: "stopped" } };
    const recovery = {
      schemaVersion: 1,
      kind: "linkedin_browser_receipt_recovery",
      action: "supersede",
      planHash: "a".repeat(64),
      receiptHash: stableJsonHash(receipt),
      supersedeReason: "Superseded by approved Prague-filtered discovery",
      receipt,
    };
    expect(isSupersededAgentTaskCheckpoint({ linkedinBrowserReceiptRecoveries: [recovery] }, taskId)).toBe(true);
    expect(isSupersededAgentTaskCheckpoint({}, taskId)).toBe(false);
    expect(isSupersededAgentTaskCheckpoint({ linkedinBrowserReceiptRecoveries: [{ ...recovery, action: "retry" }] }, taskId)).toBe(false);
    expect(isSupersededAgentTaskCheckpoint({ linkedinBrowserReceiptRecoveries: [{ ...recovery, receiptHash: "b".repeat(64) }] }, taskId)).toBe(false);
    expect(isSupersededAgentTaskCheckpoint({ linkedinBrowserReceiptRecoveries: [recovery] }, "11111111-1111-4111-8111-111111111111")).toBe(false);
  });

  it("requires a fresh persisted terminal decision for LinkedIn completion", () => {
    const createdAt = new Date("2026-09-12T10:00:00Z");
    expect(isFreshTerminalLinkedInDecision("promoted", new Date("2026-09-12T10:01:00Z"), createdAt)).toBe(true);
    expect(isFreshTerminalLinkedInDecision("claimed", new Date("2026-09-12T10:01:00Z"), createdAt)).toBe(false);
    expect(isFreshTerminalLinkedInDecision("rejected", new Date("2026-09-12T09:59:00Z"), createdAt)).toBe(false);
  });

  it("hashes opaque grants and stable search scope inputs", () => {
    expect(sha256OpaqueToken("grant")).toMatch(/^[a-f0-9]{64}$/);
    expect(searchScopeKey({ roles: ["TPM"], remote: true }, ["board", "public"]))
      .toBe(searchScopeKey({ remote: true, roles: ["TPM"] }, ["public", "board"]));
    expect(searchScopeKey({ roles: ["TPM"], schedule: { time: "09:00" } }, ["public"]))
      .toBe(searchScopeKey({ roles: ["TPM"], schedule: { time: "14:00" } }, ["public"]));
  });
});

describe("retrying a request from before tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  // Setup saved before this installation stopped offering Codex.
  async function executionWith(searchSources: string[]) {
    const stored = {
      id: "owner", searchExecutor: "codex", evaluationExecutor: "codex", searchSources,
      maxPages: 10, maxDetailFetches: 30, maxDurationSeconds: 1200, updatedAt: new Date(0),
    } as const;
    const tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [stored] }) }) }) } as unknown as AgentTaskTransaction;
    return getAgentExecutionSettings(tx);
  }
  const search = { id: "11111111-1111-4111-8111-111111111111", purpose: "search_now", payload: { text: "Find design operations roles" } };

  it("queues nothing for the direct API when the fallback assistant cannot run the saved sources", async () => {
    vi.stubEnv("COMPASS_SELECTABLE_EXECUTORS", "api,hermes");
    const linkedin = await executionWith(["public", "linkedin"]);
    // The stored Codex choice is no longer offered, so the first listed assistant runs searches.
    expect(linkedin.searchExecutor).toBe("api");
    expect(legacyRequestTask(search, linkedin, "candidate-1")).toEqual({ refusal: "The direct model API cannot read LinkedIn. Choose Codex or Hermes for searches, or switch LinkedIn off." });
    expect(legacyRequestTask(search, await executionWith(["public", "watchlist"]), "candidate-1")).toEqual({ refusal: "The direct model API cannot check Watchlist sites. Choose Codex or Hermes for searches, or switch Watchlist sites off." });
  });

  it("queues nothing for the direct API when no source is selected, and agrees with its worker on every list", async () => {
    vi.stubEnv("COMPASS_SELECTABLE_EXECUTORS", "api,hermes");
    expect(legacyRequestTask(search, await executionWith([]), "candidate-1")).toEqual({ refusal: "Enable at least one search source in Operator → Setup first" });
    // The worker (scripts/compass_worker/api.py) runs a list whose set is exactly {"public"}.
    for (const sources of [[], ["public"], ["public", "public"], ["linkedin"], ["watchlist"], ["public", "linkedin"], ["public", "watchlist"], ["public", "other"], ["other"]]) {
      const workerRuns = sources.length > 0 && sources.every((source) => source === "public");
      expect("input" in legacyRequestTask(search, await executionWith(sources), "candidate-1"), JSON.stringify(sources)).toBe(workerRuns);
    }
    // A question is not a search: question-only Setup stays valid.
    expect(legacyRequestTask({ ...search, purpose: "question" }, await executionWith([]), "candidate-1")).toMatchObject({ input: { kind: "question", executor: "api", payload: { sources: [] } } });
  });

  it("queues a public-only search, and any question, for the direct API", async () => {
    vi.stubEnv("COMPASS_SELECTABLE_EXECUTORS", "api,hermes");
    expect(legacyRequestTask(search, await executionWith(["public"]), "candidate-1")).toEqual({ input: {
      requestId: search.id, kind: "search", executor: "api", dedupeKey: `legacy-request:${search.id}`,
      payload: { text: "Find design operations roles", candidateId: "candidate-1", sources: ["public"], budgets: { maxPages: 10, maxDetailFetches: 30, maxDurationSeconds: 1200 } },
    } });
    const question = legacyRequestTask({ ...search, purpose: "question" }, await executionWith(["public", "linkedin"]), "candidate-1");
    expect(question).toMatchObject({ input: { kind: "question", executor: "api" } });
  });

  it("keeps the stored assistant, with every saved source, while this installation offers it", async () => {
    vi.stubEnv("COMPASS_SELECTABLE_EXECUTORS", "codex,api");
    expect(legacyRequestTask(search, await executionWith(["public", "linkedin", "watchlist"]), "candidate-1")).toMatchObject({ input: { kind: "search", executor: "codex", payload: { sources: ["public", "linkedin", "watchlist"] } } });
    // As before this rule: another assistant's retry is queued with whatever Setup holds.
    expect(legacyRequestTask(search, await executionWith([]), "candidate-1")).toMatchObject({ input: { kind: "search", executor: "codex", payload: { sources: [] } } });
  });
});

describe("scheduled search occurrence", () => {
  it("becomes due only after today's local wall time and keeps a date-only identity", () => {
    expect(getDueScheduleOccurrence(daily, "Europe/Prague", new Date("2026-09-12T06:59:00Z"))).toBeNull();
    const due = getDueScheduleOccurrence(daily, "Europe/Prague", new Date("2026-09-12T07:01:00Z"));
    expect(due).toEqual({
      localDate: "2026-09-12",
      occurrenceKey: "owner:scheduled-search:2026-09-12",
      scheduledLocalTime: "2026-09-12T09:00[Europe/Prague]",
    });
    const changed = getDueScheduleOccurrence({ ...daily, time: "07:30", maxJobs: 50 }, "Europe/Prague", new Date("2026-09-12T12:00:00Z"));
    expect(changed?.occurrenceKey).toBe(due?.occurrenceKey);
  });

  it("honours weekday and custom-day schedules without historical replay", () => {
    const sunday = new Date("2026-09-13T10:00:00Z");
    expect(getDueScheduleOccurrence({ ...daily, frequency: "weekdays" }, "UTC", sunday)).toBeNull();
    expect(getDueScheduleOccurrence({ ...daily, frequency: "custom", days: ["sun"] }, "UTC", sunday)?.localDate).toBe("2026-09-13");
    expect(getDueScheduleOccurrence({ ...daily, enabled: false }, "UTC", sunday)).toBeNull();
  });

  it("uses the first real tick after a skipped DST wall time", () => {
    const skippedTime = { ...daily, time: "02:30" };
    const afterSpringForward = new Date("2026-03-29T01:05:00Z"); // 03:05 in Prague; 02:30 did not exist.
    expect(getDueScheduleOccurrence(skippedTime, "Europe/Prague", afterSpringForward)?.localDate).toBe("2026-03-29");
  });
});

describe("LinkedIn scan contract", () => {
  const plan = {
    schema_version: 2 as const,
    track: "fresh" as const,
    policy_hash: "a".repeat(64),
    lanes: [
      { lane_key: "prague-tpm", query: "technical program manager", search_url: "https://www.linkedin.com/jobs/search/?keywords=technical+program+manager&location=Prague" },
      { lane_key: "eu-remote", query: "program manager", search_url: "https://www.linkedin.com/jobs/search/?keywords=program+manager&f_WT=2" },
    ],
  };

  it("freezes a lane-order-independent plan and excludes a caller-supplied time window", () => {
    expect(linkedinScanPlanSchema.safeParse(plan).success).toBe(true);
    expect(linkedinScanPlanHash("scope", plan.policy_hash, plan)).toBe(linkedinScanPlanHash("scope", plan.policy_hash, { ...plan, lanes: [...plan.lanes].reverse() }));
    expect(linkedinScanPlanHash("scope", plan.policy_hash, plan)).toBe(linkedinScanPlanHash("scope", plan.policy_hash, { ...plan, track: "backfill" }));
    expect(linkedinScanPlanSchema.parse(({ ...plan, track: undefined })).track).toBe("backfill");
    expect(linkedinScanPlanSchema.safeParse({ ...plan, schema_version: 1 }).success).toBe(false);
    expect(linkedinScanPlanSchema.safeParse({ ...plan, lanes: [{ ...plan.lanes[0], search_url: `${plan.lanes[0].search_url}&f_TPR=r86400` }] }).success).toBe(false);
  });

  it("requires a complete cursor chain and rejects non-terminal empty pages", () => {
    const base = { track: "fresh" as const, plan_hash: "b".repeat(64), lane_key: "prague-tpm", page: 1, page_complete: true as const, job_ids: ["123456789"], pending_detail_job_ids: [], exhausted: false };
    expect(linkedinScanPageSchema.safeParse({ ...base, next_cursor: "page-2" }).success).toBe(true);
    expect(linkedinScanPageSchema.safeParse(base).success).toBe(false);
    expect(linkedinScanPageSchema.safeParse({ ...base, job_ids: [], next_cursor: "page-2" }).success).toBe(false);
    expect(linkedinScanPageSchema.safeParse({ ...base, exhausted: true, next_cursor: "page-2" }).success).toBe(false);
  });

  it("isolates corrected result extraction from legacy pending IDs and completion", () => {
    const legacyHash = linkedinScanPlanHash("scope", plan.policy_hash, plan);
    const corrected = linkedinScanPlanSchema.parse({ ...plan, collector_revision: 2 });
    expect(corrected.collector_revision).toBe(2);
    expect(linkedinScanPlanHash("scope", plan.policy_hash, corrected)).not.toBe(legacyHash);
    expect(linkedinScanPlanHash("scope", plan.policy_hash, { ...plan, collector_revision: 1 })).toBe(legacyHash);
    expect(linkedinScanPlanSchema.safeParse({ ...plan, collector_revision: 3 }).success).toBe(false);
  });

  it("declares the 30-day bootstrap, exact 1-day daily window and provider cap", () => {
    expect(LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS).toBe(2_592_000);
    expect(LINKEDIN_DAILY_LOOKBACK_SECONDS).toBe(86_400);
    expect(LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP).toBe(1_000);
  });

  it("requires a lane when an incomplete-page stop preserves pending details", () => {
    const stop = { track: "fresh", plan_hash: "c".repeat(64), reason: "pagination_unverified", pending_detail_job_ids: ["123456789"] };
    expect(linkedinScanStopSchema.safeParse(stop).success).toBe(false);
    expect(linkedinScanStopSchema.safeParse({ ...stop, lane_key: "prague-tpm" }).success).toBe(true);
  });

  it("ties unavailable detail stops to one durable job ID", () => {
    const stop = { track: "fresh", plan_hash: "d".repeat(64), reason: "detail_unavailable" };
    expect(linkedinScanStopSchema.safeParse(stop).success).toBe(false);
    expect(linkedinScanStopSchema.safeParse({ ...stop, detail_job_id: "123456789" }).success).toBe(true);
    expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_cap", detail_job_id: "123456789" }).success).toBe(false);
  });

  it("accepts the kind of trouble only with the stop it belongs to", () => {
    const stop = { track: "backfill", plan_hash: "e".repeat(64) };
    for (const trouble of ["challenge", "different_account", "signed_out"]) {
      expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "authentication_required", trouble }).success).toBe(true);
      expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_backoff", trouble }).success).toBe(false);
    }
    for (const trouble of ["refused", "slow", "errors"]) {
      expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_backoff", trouble }).success).toBe(true);
      expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "authentication_required", trouble }).success).toBe(false);
    }
    // An earlier worker names no trouble; no other stop takes one, and no other word is one.
    expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_backoff" }).success).toBe(true);
    expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_cap", trouble: "refused" }).success).toBe(false);
    expect(linkedinScanStopSchema.safeParse({ ...stop, reason: "source_backoff", trouble: "curious" }).success).toBe(false);
  });
});
