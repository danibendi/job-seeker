import { describe, expect, it, vi } from "vitest";
import { cvVariants, requests, strategySections } from "../src/db/schema";
import { mergeWorkerCheckpoint } from "../src/lib/agent-task-contract";
import { LINKEDIN_INACTIVE_INSTRUCTION, modelCheckpointView, modelPayloadView } from "../src/lib/agent-task-context";
import { getTaskContext, getTaskContextSection, type TaskRow, type TaskTx } from "../src/lib/task-capabilities";

vi.mock("@/lib/linkedin-store", () => ({ linkedinPolicy: vi.fn(async () => ({ policyHash: "a".repeat(64), settings: {}, effectivePolicy: {} })) }));

const taskId = "22222222-2222-4222-8222-222222222222";
const requestId = "55555555-5555-4555-8555-555555555555";

type Scenario = { name: string; task: Record<string, unknown>; request: Record<string, unknown>; checkpoint?: Record<string, unknown>; active: string[]; linkedinForModel: boolean; linkedinCheckpointForModel: boolean };

// A LinkedIn stage recorded by an earlier attempt (this task is on attempt 2).
const linkedinStage = { linkedin_collection: { attempt: 1, collected: true }, linkedin_collection_result: { collection: { pages: 2 } } };
// The app's own bookkeeping from that attempt: two LinkedIn keys and one unrelated key.
const linkedinServer = { linkedinBrowserAttempts: [{ attempt: 1, status: "stopped" }], linkedinFailureRecovery: { attempt: 1 } };
const receipts = { publicSourceReceipts: { "receipt-synthetic": { http_status: 200 } } };
const earlierBudget = { public_search_remaining_budget: { linkedinLimit: { maxPages: 8 }, linkedinUsed: { pages: 2 }, remaining: { maxPages: 8 } } };
const earlierRecoveries = { linkedinBrowserReceiptRecoveries: [{ attempt: 1 }] };
const earlierAttempt = { ...linkedinStage, ...earlierBudget, ...earlierRecoveries, _server: { ...linkedinServer, ...receipts }, message: "LinkedIn: 2 pages, 3 detail reads", public_web: { complete: false } };

function searchPayload(sources: string[], extra: Record<string, unknown> = {}) {
  return { candidateId: "candidate-synthetic", sources: [...sources], budgets: { maxPages: 10 }, execution: { executor: "codex", sources: [...sources], maxPages: 10 }, ...extra };
}

const scenarios: Scenario[] = [
  {
    name: "LinkedIn requested but not connected",
    task: searchPayload(["public"], { requestedSources: ["linkedin", "public"], linkedinSkipped: "not_connected", linkedinPace: { synthetic: true } }),
    checkpoint: earlierAttempt,
    request: searchPayload(["linkedin", "public"]),
    active: ["public"],
    linkedinForModel: false,
    linkedinCheckpointForModel: false,
  },
  {
    name: "LinkedIn active for the model",
    task: searchPayload(["linkedin", "public"], { requestedSources: ["linkedin", "public"], linkedinPace: { synthetic: true }, linkedinAccount: { expectedName: "Synthetic Owner", connectedAt: "2030-01-01T00:00:00.000Z" } }),
    checkpoint: earlierAttempt,
    request: searchPayload(["linkedin", "public"]),
    active: ["linkedin", "public"],
    linkedinForModel: true,
    linkedinCheckpointForModel: true,
  },
  {
    name: "LinkedIn already read by the worker's fixed code",
    task: searchPayload(["linkedin", "public"], { requestedSources: ["linkedin", "public"], linkedinPace: { synthetic: true }, linkedinAccount: { expectedName: "Synthetic Owner", connectedAt: "2030-01-01T00:00:00.000Z" } }),
    checkpoint: { linkedin_collection: { attempt: 2, collected: true }, linkedin_collection_result: { collection: { pages: 2 } }, public_search_remaining_budget: { remaining: { maxPages: 8 } }, _server: { linkedinBrowserAttempts: [{ attempt: 2, status: "stopped" }], ...receipts } },
    request: searchPayload(["linkedin", "public"]),
    active: ["public"],
    linkedinForModel: false,
    linkedinCheckpointForModel: true,
  },
  {
    name: "LinkedIn never requested",
    task: searchPayload(["public"]),
    request: searchPayload(["public"]),
    active: ["public"],
    linkedinForModel: false,
    linkedinCheckpointForModel: false,
  },
];

function taskRow(scenario: Scenario) {
  return {
    id: taskId, kind: "search", executor: "codex", status: "running", attemptCount: 2, requestId, snapshotId: null,
    payload: structuredClone(scenario.task), checkpoint: structuredClone(scenario.checkpoint ?? {}), claimTokenHash: "hash",
  } as unknown as TaskRow;
}

function database(request: Record<string, unknown>, cvText = "Synthetic CV") {
  const rowsFor = (table: unknown) => table === requests ? [{ id: requestId, text: "Run a job search now", purpose: "search_now", payload: structuredClone(request) }]
    : table === cvVariants ? [{ id: "cv-1", name: "Synthetic CV", contentMd: cvText, version: 1 }]
    : table === strategySections ? [] : [];
  const tx = {
    select: () => ({ from: (table: unknown) => {
      const rows = rowsFor(table);
      return {
        orderBy: async () => rows,
        where: () => ({ limit: async () => rows }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve),
      };
    } }),
  };
  return tx as unknown as TaskTx;
}

type ModelPayload = { sources?: unknown; execution?: { sources?: unknown }; requestedSources?: unknown; linkedinSkipped?: unknown; linkedinAccount?: unknown };

function expectModelView(view: { task: { payload: ModelPayload; checkpoint: Record<string, unknown> }; request: { payload: ModelPayload }; instructions: string[] }, scenario: Scenario) {
  for (const payload of [view.task.payload, view.request.payload]) {
    expect(payload).not.toHaveProperty("requestedSources");
    expect(payload).not.toHaveProperty("linkedinSkipped");
    expect(payload.sources).toEqual(scenario.active);
    expect(payload.execution?.sources).toEqual(scenario.active);
  }
  // Every top-level payload key named linkedin… follows LinkedIn, including ones this code does not know.
  for (const key of Object.keys(scenario.task).filter((name) => name.startsWith("linkedin"))) {
    expect(key in view.task.payload).toBe(scenario.linkedinForModel);
  }
  // An earlier attempt's LinkedIn checkpoint is hidden once LinkedIn is inactive; this attempt's stays.
  const checkpoint = scenario.checkpoint ?? {};
  // Hidden with it: every linkedin… key, the budget split and the earlier progress message.
  const hiddenKey = (name: string) => name.startsWith("linkedin") || name === "public_search_remaining_budget" || name === "message";
  for (const key of Object.keys(checkpoint).filter(hiddenKey)) {
    expect(key in view.task.checkpoint).toBe(scenario.linkedinCheckpointForModel);
  }
  for (const key of Object.keys(checkpoint).filter((name) => !hiddenKey(name) && name !== "_server")) {
    expect(view.task.checkpoint[key]).toEqual(checkpoint[key]);
  }
  // The app's _server state loses only its linkedin… keys, and only when the LinkedIn stage is hidden.
  const server = checkpoint._server as Record<string, unknown> | undefined;
  if (server) {
    const seen = view.task.checkpoint._server as Record<string, unknown>;
    if (scenario.linkedinCheckpointForModel) expect(seen).toEqual(server);
    else expect(seen).toEqual(Object.fromEntries(Object.entries(server).filter(([key]) => !key.startsWith("linkedin"))));
  }
  const instructions = view.instructions.join("\n");
  if (scenario.linkedinForModel) {
    expect(instructions).toContain("get_linkedin_scan_state");
    expect(instructions).not.toContain(LINKEDIN_INACTIVE_INSTRUCTION);
  } else {
    expect(instructions).toContain(LINKEDIN_INACTIVE_INSTRUCTION);
    expect(instructions).not.toContain("get_linkedin_scan_state");
  }
}

async function readSection(task: TaskRow, tx: TaskTx, version: string, section: "core" | "task" | "request") {
  let cursor = 0;
  let encoded = "";
  for (;;) {
    const chunk = await getTaskContextSection(task, { context_version: version, section, cursor }, tx) as { data_json_chunk: string; next_cursor: number | null };
    encoded += chunk.data_json_chunk;
    if (chunk.next_cursor === null) return JSON.parse(encoded);
    cursor = chunk.next_cursor;
  }
}

describe("task context as a model sees it", () => {
  it.each(scenarios)("normal context: $name", async (scenario) => {
    const task = taskRow(scenario);
    const context = await getTaskContext(task, database(scenario.request)) as unknown as Parameters<typeof expectModelView>[0] & { context_mode?: string };
    expect(context.context_mode).toBeUndefined();
    expectModelView(context, scenario);
    // The stored task, which the worker claims and retries from, keeps every field.
    expect(task.payload).toEqual(scenario.task);
    expect(task.checkpoint).toEqual(scenario.checkpoint ?? {});
  });

  it.each(scenarios)("paged context: $name", async (scenario) => {
    const task = taskRow(scenario);
    const tx = database(scenario.request, "Synthetic CV line. ".repeat(6_000));
    const manifest = await getTaskContext(task, tx) as unknown as { context_mode?: string; context_version: string; instructions: string[] };
    expect(manifest.context_mode).toBe("sectioned");
    const [taskSection, requestSection, core] = [
      await readSection(task, tx, manifest.context_version, "task"),
      await readSection(task, tx, manifest.context_version, "request"),
      await readSection(task, tx, manifest.context_version, "core"),
    ];
    expect(core.instructions).toEqual(manifest.instructions);
    expectModelView({ task: taskSection, request: requestSection, instructions: core.instructions }, scenario);
    expect(task.payload).toEqual(scenario.task);
    expect(task.checkpoint).toEqual(scenario.checkpoint ?? {});
  });

  it.each([
    { name: "only an earlier LinkedIn stage", skipped: linkedinStage, absent: {} },
    { name: "an earlier LinkedIn stage and the app's LinkedIn bookkeeping", skipped: { ...linkedinStage, _server: linkedinServer }, absent: {} },
    { name: "LinkedIn bookkeeping beside other app state", skipped: { ...linkedinStage, _server: { ...linkedinServer, ...receipts } }, absent: { _server: receipts } },
    { name: "an earlier budget split, receipt recoveries and a LinkedIn progress message", skipped: { ...linkedinStage, ...earlierBudget, ...earlierRecoveries, message: "LinkedIn collection stage finished", public_web: { complete: false } }, absent: { public_web: { complete: false } } },
  ])("gives a skipped and an unrequested LinkedIn the same model view: $name", async ({ skipped: skippedCheckpoint, absent: absentCheckpoint }) => {
    const [skipped, absent] = [{ ...scenarios[0], checkpoint: skippedCheckpoint }, { ...scenarios[3], checkpoint: absentCheckpoint }];
    const comparable = (context: Record<string, unknown>) => ({ ...context, serverNowUtc: null });
    const skippedTx = database(skipped.request);
    const absentTx = database(absent.request);
    expect(comparable(await getTaskContext(taskRow(skipped), skippedTx) as Record<string, unknown>))
      .toEqual(comparable(await getTaskContext(taskRow(absent), absentTx) as Record<string, unknown>));
    // The same holds in the paged context's task section.
    const big = "Synthetic CV line. ".repeat(6_000);
    const [skippedBig, absentBig] = [database(skipped.request, big), database(absent.request, big)];
    const skippedManifest = await getTaskContext(taskRow(skipped), skippedBig) as unknown as { context_version: string };
    const absentManifest = await getTaskContext(taskRow(absent), absentBig) as unknown as { context_version: string };
    expect(await readSection(taskRow(skipped), skippedBig, skippedManifest.context_version, "task"))
      .toEqual(await readSection(taskRow(absent), absentBig, absentManifest.context_version, "task"));
  });

  it("keeps the hidden keys in what is stored when a model saves a checkpoint from its view", () => {
    const task = taskRow(scenarios[0]);
    const view = modelCheckpointView(task, task.checkpoint);
    expect(view).not.toHaveProperty("linkedin_collection");
    expect(view._server).toEqual(receipts);
    const stored = mergeWorkerCheckpoint(task.checkpoint, { ...view, message: "Saved by the model" });
    expect(stored).toEqual({ ...earlierAttempt, message: "Saved by the model" });
  });

  it("opens the current-attempt exception only for a stage that finished in a real current attempt", () => {
    const payload = searchPayload(["public"], { linkedinSkipped: "signed_out" });
    const view = (attemptCount: unknown, stage: Record<string, unknown>) => modelCheckpointView(
      { kind: "search", payload, attemptCount: attemptCount as number | undefined, checkpoint: { linkedin_collection: stage } },
      { linkedin_collection: stage, ...earlierBudget, message: "Synthetic progress" },
    );
    // No attempt number on either side, or a stage attempt that is not a whole number: hidden.
    expect(view(undefined, { collected: true })).toEqual({});
    expect(view(1, { attempt: true, collected: true })).toEqual({});
    expect(view(1.5, { attempt: 1.5, collected: true })).toEqual({});
    expect(view(0, { attempt: 0, collected: true })).toEqual({});
    // Recorded for this attempt but never finished: hidden.
    expect(view(2, { attempt: 2, collected: false })).toEqual({});
    // Finished in this attempt, collected or partial (what the router writes): shown whole.
    expect(view(2, { attempt: 2, collected: true })).toHaveProperty("public_search_remaining_budget");
    const partial = { attempt: 2, collected: false, stage_finished: true };
    expect(view(2, partial)).toEqual({ linkedin_collection: partial, ...earlierBudget, message: "Synthetic progress" });
  });

  it("keeps an ordinary public search's checkpoint, progress message included", () => {
    const checkpoint = { message: "Saved 2 roles", public_web: { complete: false }, _server: receipts };
    const task = { kind: "search" as const, payload: searchPayload(["public"]), attemptCount: 2, checkpoint };
    expect(modelCheckpointView(task, checkpoint)).toBe(checkpoint);
  });

  it("leaves a payload or checkpoint that is not a plain object alone", () => {
    const task = taskRow(scenarios[0]);
    expect(modelPayloadView(task, null as unknown as Record<string, unknown>)).toBeNull();
    expect(modelCheckpointView(task, ["linkedin_collection"] as unknown as Record<string, unknown>)).toEqual(["linkedin_collection"]);
  });

  it("drops an emptied _server from the view and leaves one that is not a plain object alone", () => {
    const task = taskRow(scenarios[0]);
    expect(modelCheckpointView(task, { ...linkedinStage, _server: linkedinServer })).toEqual({});
    expect(modelCheckpointView(task, { ...linkedinStage, _server: ["linkedinBrowserAttempts"] })).toEqual({ _server: ["linkedinBrowserAttempts"] });
  });
});
