import { describe, expect, it, vi } from "vitest";
import { cvVariants, requests, strategySections } from "../src/db/schema";
import { LINKEDIN_INACTIVE_INSTRUCTION } from "../src/lib/agent-task-context";
import { getTaskContext, getTaskContextSection, type TaskRow, type TaskTx } from "../src/lib/task-capabilities";

vi.mock("@/lib/linkedin-store", () => ({ linkedinPolicy: vi.fn(async () => ({ policyHash: "a".repeat(64), settings: {}, effectivePolicy: {} })) }));

const taskId = "22222222-2222-4222-8222-222222222222";
const requestId = "55555555-5555-4555-8555-555555555555";

type Scenario = { name: string; task: Record<string, unknown>; request: Record<string, unknown>; checkpoint?: Record<string, unknown>; active: string[]; linkedinForModel: boolean; linkedinCheckpointForModel: boolean };

// A LinkedIn stage recorded by an earlier attempt (this task is on attempt 2).
const earlierAttempt = { linkedin_collection: { attempt: 1, collected: true }, linkedin_collection_result: { collection: { pages: 2 } }, message: "Synthetic progress" };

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
    checkpoint: { linkedin_collection: { attempt: 2, collected: true }, linkedin_collection_result: { collection: { pages: 2 } }, public_search_remaining_budget: { remaining: { maxPages: 8 } } },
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
  for (const key of ["linkedin_collection", "linkedin_collection_result"].filter((name) => name in checkpoint)) {
    expect(key in view.task.checkpoint).toBe(scenario.linkedinCheckpointForModel);
  }
  for (const key of Object.keys(checkpoint).filter((name) => !name.startsWith("linkedin_collection"))) {
    expect(view.task.checkpoint[key]).toEqual(checkpoint[key]);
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

  it("gives a skipped and an unrequested LinkedIn the same model view", async () => {
    // Only an earlier attempt's LinkedIn stage in the checkpoint, which the model view hides.
    const { message: _message, ...linkedinOnly } = earlierAttempt;
    void _message;
    const [skipped, absent] = [{ ...scenarios[0], checkpoint: linkedinOnly }, scenarios[3]];
    const skippedContext = await getTaskContext(taskRow(skipped), database(skipped.request)) as Record<string, unknown>;
    const absentContext = await getTaskContext(taskRow(absent), database(absent.request)) as Record<string, unknown>;
    const comparable = (context: Record<string, unknown>) => ({ ...context, serverNowUtc: null });
    expect(comparable(skippedContext)).toEqual(comparable(absentContext));
  });
});
