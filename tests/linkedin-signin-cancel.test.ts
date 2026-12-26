import { beforeEach, describe, expect, it, vi } from "vitest";

// Cancel on the LinkedIn card, with the database replaced by a recording transaction.
const state = vi.hoisted(() => ({
  task: null as { id: string; status: string; leaseExpiresAt: Date | null } | null,
  row: { signinTaskId: null as string | null, signinOutcome: null as string | null },
  inserts: [] as Record<string, unknown>[],
}));
const store = vi.hoisted(() => ({ endLinkedinSignin: vi.fn(), cancelAgentTask: vi.fn() }));

vi.mock("@/db", () => {
  const rows = () => {
    const chain = { from: () => chain, where: () => chain, limit: () => chain, for: async () => (state.task ? [state.task] : []) };
    return chain;
  };
  const tx = { select: rows, insert: () => ({ values: async (value: Record<string, unknown>) => { state.inserts.push(value); } }) };
  return { getDb: () => ({ transaction: async (run: (t: typeof tx) => unknown) => run(tx) }), hasDatabase: () => true };
});
vi.mock("@/lib/agent-tasks", () => ({ cancelAgentTask: store.cancelAgentTask, enqueueAgentTask: vi.fn(), getAgentExecutionSettings: vi.fn() }));
vi.mock("@/lib/workspace", () => ({ getWorkspace: vi.fn() }));
vi.mock("@/lib/linkedin-connection-store", () => ({
  endLinkedinSignin: store.endLinkedinSignin, eraseExpiredSigninLink: vi.fn(), linkedinSignInNeeded: vi.fn(),
  lockLinkedinConnection: async () => state.row, readLinkedinConnection: vi.fn(), signinWindowSeconds: vi.fn(),
}));

import { cancelLinkedinSignin } from "@/lib/linkedin-connection";

const TASK = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("cancelling a LinkedIn sign-in from the card", () => {
  beforeEach(() => {
    state.task = { id: TASK, status: "running", leaseExpiresAt: null };
    state.row = { signinTaskId: TASK, signinOutcome: null };
    state.inserts = [];
    store.endLinkedinSignin.mockClear();
    store.cancelAgentTask.mockClear();
  });

  it("records one Timeline line for the owner in the cancelling transaction", async () => {
    expect(await cancelLinkedinSignin(TASK)).toBe(true);
    expect(store.cancelAgentTask).toHaveBeenCalledOnce();
    expect(state.inserts).toEqual([{ actor: "owner", type: "linkedin_signin_cancelled", payload: { task_id: TASK }, message: "Cancelled the LinkedIn sign-in." }]);
  });

  it("records nothing when there is nothing to cancel", async () => {
    // A card left open from an earlier session, one that already ended, and an unknown task.
    for (const setup of [
      () => { state.row = { signinTaskId: OTHER, signinOutcome: null }; },
      () => { state.row = { signinTaskId: TASK, signinOutcome: "expired" }; },
      () => { state.task = null; },
    ]) {
      // Each case starts from a sign-in that could be cancelled, so only its own change stops it.
      state.task = { id: TASK, status: "running", leaseExpiresAt: null };
      state.row = { signinTaskId: TASK, signinOutcome: null };
      setup();
      expect(await cancelLinkedinSignin(TASK)).toBe(false);
    }
    expect(state.inserts).toEqual([]);
    expect(store.endLinkedinSignin).not.toHaveBeenCalled();
  });
});
